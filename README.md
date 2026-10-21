# Netlist Graph Builder

> 历史脱敏说明：本记录保留当时的功能、测量与结论；专用输入及命名细节已移除，旧结果不重新归属于当前演示样例。


Linux 单文件启动器、CMake 构建和 EDA/Tcl 集成说明见 [LINUX_SINGLE_FILE_LAUNCHER.md](docs/LINUX_SINGLE_FILE_LAUNCHER.md)。

Netlist Graph Builder 是一个离线可用的 gate-level structural Verilog schematic browser。在没有 Liberty `.lib` 和大型 EDA 工具的环境中，它可以解析网表、推断常见 cell/pin 语义，并提供可搜索、可追踪、可对比的交互式 SVG 结构图。

当前发布：`v1.1.2`（2026-10-21 按用户要求覆盖更新，同版本号重新生成附件并移动标签）。默认 H08，失败依次降级至 ELK、Simple；Simple 失败后停止。自动降级不覆盖首选项；没有 preference 版本的旧 Simple 会话一次性恢复 H08，此后主动选择 Simple/ELK 仍会保留。生产级 AIG 导入尚未提供。

H08 可在 clone 后直接离线 import，无构建或安装步骤，见[静态包契约](docs/design/elk_h08_package.md)。
开发过程、失败试验、验收和限制见[H08开发总结](docs/reports/h08_development_summary.md)。
验证记录须区分版本和环境：v1.1.1 在 Linux 曾为 46/47（DP020 超过 45 秒）；2026-10-16 的修复源码在 Linux/Node 24.16.0 为 47/47、硬违规 0。后一次通过不撤销历史超时，也不承诺跨环境性能稳定性。
视觉接受限于已评审语料，不代表任意图均与 ELK 等价。旧 Native 算法仅保留在测试参考目录，不进入离线运行时。

完整功能说明、操作步骤、格式示例和故障排查请阅读：[完整使用教程](docs/USER_GUIDE.md)。Windows 发布包根目录也包含 `USER_GUIDE.md`。

## v0.7.3 新增与调整

| 能力 | 使用位置 | 当前行为 |
| --- | --- | --- |
| 多 cell Focused | Search、View 区和 Focused root chips | 点击未绘制的 cell 搜索结果会追加为 root，不替换已有 roots；`+ Focus`/`Add selected` 显式追加，`Set selected as Focused` 显式替换 |
| Module hierarchy | 左侧可折叠 `Module hierarchy` | 展示实例层次并可点击切换 module；关闭时不构建列表，递归或超大层次会有界截断 |
| 间距直接输入 | Layout 区的 Wire/Cell spacing | 滑块旁可输入数字，提交后吸附到最近的 4 的倍数并限制在合法范围 |
| 垂直 pin 连线可读性 | Simple 与 Adjust 布线 | top/bottom pin 的最后一段会预留可见转角，避免横向距离过小时折线看不清 |
| 恢复与导入可靠性 | Session、Layout Golden、拖放和 Paste | Golden v3 使用内容 fingerprint 并恢复 Focused 深度；批量输入按网表、Timing、Golden 顺序等待完成，失败不会伪装成成功 |
| 大图完成态渲染 | Whole、Focused 和 Compare | 渐进阈值按节点与连线总量计算；完成态恢复 wire bridge、label 和命中区域 |

## 主要功能

### 浏览与追踪

- 解析常见 structural Verilog：module、port、wire、assign、cell instance 和 escaped identifier。
- 在没有 `.lib` 时，根据 cell/pin 命名推断 gate kind 与 pin direction；未知 cell 显示为 blackbox。
- 搜索 module、port、net、instance 和 cell type，并定位图中对象。
- 可展开 Module hierarchy 列表查看模块实例层次，点击节点切换当前 module。
- 查看 cell、port、net 的 pin/net、driver/load、fanin/fanout 和推断来源。
- Selection 面板中的 net、driver/load、直接 fanin/fanout 可点击跳转，并自动选中、居中目标对象。
- 切换 Whole 和 Focused；Focused 支持多个 roots 和独立的前后向深度，大 module 默认 Search-first。
- module 前进/后退恢复视图、选择与 viewport；可将所选 cell 一键居中放大，或设为新的 Focused root。

### 布局与展示

- 使用分层布局和正交 wire 渲染 SVG schematic，支持缩放、平移和 Fit。
- H08/ELK/Simple 布局 provider 离线切换，Wire/Cell spacing 支持滑块和数字输入。
- Adjust 模式下调整节点位置、尺寸、显示属性和 pin direction；相连 wire 在操作结束后重新布线。
- 大图支持渐进渲染、fanout hub 和低缩放降细节；后续性能路径按完整图处理，不再扩展结构分组折叠。
- 支持保存、校验和载入 layout Golden，并导出带完整样式的离线 SVG。

### 对比、时序与集成

- 双 module 上下或左右对比、同步交互、同名 output cone 和启发式差异高亮。
- Compare 两侧保持独立 Focused roots，并可选择同步匹配 cell 的 add/remove/clear 操作。
- 导入旧 LocResyn 与新 Global/Local 边界 timing，按全图 snapshot/metric 策略显示 cell/port badge 和 critical 标记。
- 支持文件选择、拖放、全局粘贴和 Paste 文本框，自动识别 Verilog、layout Golden 与 LocResyn timing 日志。
- 识别层次化子 module 实例，双击实例可直接跳转到对应 module 定义。
- 同一浏览器标签页刷新后恢复网表、module、Focused roots/depth、搜索、provider、布局选项和 pan/zoom。
- 编辑、持久化和导入导出未知 cell type 的 gate/pin 定义；Process Log 可过滤、复制和导出。
- Node、Python、Windows 和 Linux 单文件启动器可由 EDA 工具指定 netlist、timing、module、focus 与局部深度；Linux 提供可复用 Tcl helper。

## 运行

### Windows 正式版（无需安装 Node.js）

Windows 离线包为 `NetlistGraphBuilder-v1.1.2-win-x64.zip`，完整解压后双击 `NetlistGraphBuilder.exe`。程序只在本机 `127.0.0.1` 启动服务并打开默认浏览器；使用期间保留启动窗口，按 `Ctrl+C` 可退出。

发布包同时包含 `examples` 示例网表、README、CHANGELOG 和 ELKJS 许可证。不要只复制 exe：它需要同目录下的 `app` 资源目录。若默认端口 4173 被占用，启动器会自动尝试后续空闲端口。

维护者可通过以下命令重新构建 Windows 发布包；产物和 SHA-256 校验文件位于 `dist/`：

```powershell
npm run release:windows
```

### Linux 单文件与 CMake

Release 新增 `NetlistGraphBuilder-v1.1.2-linux-x64` 单文件 ELF 及 `.sha256`；下载后 `chmod +x` 再执行。
它在 Linux x86-64/glibc 2.35 环境构建与验证，不承诺 CentOS 7 或任意发行版直接兼容。
Tcl helper 可从发布附件 `ngb.tcl` 下载，也可从仓库 `tools/eda/ngb.tcl` 获取。

Linux 构建机需要 CMake 3.16+、C++11 编译器和 POSIX threads；运行机无需 Node/Python 或项目资源目录，但仍依赖目标平台的系统库及浏览器：

```bash
cmake -S . -B build/linux -DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_TESTS=ON
cmake --build build/linux --target ngb -j2
ctest --test-dir build/linux --output-on-failure
./build/linux/native/ngb start --netlist ./examples/two_equivalent_style_modules.v --port 0 --no-open
```

`NGB_BUILD_TESTS=ON` 仅在构建测试时需要 Python 3.6+；Tcl 测试另需 `tclsh`。也可 `cmake -S native` 独立构建，此时二进制位于对应构建目录的 `ngb`。
EDA 的安装目录、Tcl `Start/Status/Stop`、父进程清理和跨发行版限制见 [Linux 单文件指南](docs/LINUX_SINGLE_FILE_LAUNCHER.md)。

### VS Code 一键启动（源码预览）

仓库已包含 VS Code task 和 launch 配置。在本地工作区或 Remote-SSH 工作区中打开仓库后：

1. 打开 `Run and Debug`（`Ctrl+Shift+D`）。
2. 选择 `Netlist Graph Builder: Open View`。
3. 按 `F5`。

VS Code 会启动远端预览服务，并在编辑器区域的 Integrated Browser 标签页中打开网表视图。服务仅监听远端 `127.0.0.1:4173`；工作区配置会启用 VS Code 的远端浏览器代理并保留 4173 端口转发，不需要开放服务器防火墙端口。

源码预览脚本 `tools/start-preview.sh` 按以下顺序选择运行时（不是单文件 `ngb` 的依赖链）：

1. 如果 `node` 可正常执行，使用 `tools/serve.mjs`；
2. 否则，如果存在 Python 3，使用无第三方依赖的 `tools/serve.py`；
3. 两者都不可用时，在 VS Code Terminal 中给出明确错误。

因此 CentOS 7 即使无法运行要求较新 glibc 的 Node.js 官方二进制，也可以通过 Python 3 启动视图。建议先检查：

```bash
python3 --version
```

如果当前 VS Code 版本没有 `editor-browser` 调试类型，可以先运行 `Terminal > Run Task > Netlist Graph Builder: Serve`，再从 `Ports` 面板转发 4173，并执行 `Browser: Open Integrated Browser` 打开 `http://127.0.0.1:4173/`。

> CentOS 7 兼容说明：[当前 VS Code Remote Development 官方基线](https://code.visualstudio.com/docs/remote/linux)要求 glibc 2.28、libstdc++ 3.4.25 和 kernel 4.18，CentOS 7 已不在正式支持范围内。如果 Remote-SSH 本身无法连接，应优先升级到 Rocky Linux、AlmaLinux 或 RHEL 8+；也可以按 [VS Code Remote FAQ](https://code.visualstudio.com/docs/remote/faq) 配置自定义 sysroot。项目提供的 Python 回退只解决预览服务运行时，不会修复 VS Code Server 自身的系统依赖。

### 命令行启动

常规开发需要 Node.js 18 或更高版本。项目没有外部运行依赖：

```bash
npm start
```

老版本 Linux 也可以直接使用 Python 3：

```bash
python3 -u tools/serve.py
```

启动器只监听 `127.0.0.1`，默认自动打开浏览器；用 `--no-open` 只启动服务，用 `--port` 或 `PORT` 修改端口。启动成功后 stdout 输出一行 JSON ready 信息，EDA 进程可以据此取得最终 URL 和启动目标。

### EDA 启动接口

Node、Python、Windows 与 Linux `ngb` 共享主要业务参数。下面的命令会加载指定网表和时序，打开 `top`，并以 `u0` 为中心显示前向 1 层、后向 2 层的局部图：

```powershell
node tools/serve.mjs --netlist "C:\EDA jobs\design one.v" --timing "C:\EDA jobs\timing one.txt" --cell-config "C:\EDA jobs\cells.json" --module top --focus u0 --fanin-depth 1 --fanout-depth 2 --no-open
```

Python 用法只需将命令头替换为 `python3 -u tools/serve.py`；Windows 发布包使用 `NetlistGraphBuilder.exe`。可用参数如下：

- `--netlist <path>`、`--timing <path>`、`--cell-config <path>`：启动输入；含空格的路径需要按 shell 规则加引号。
- `--module <name>`、`--focus <instance>`：初始 module 与聚焦 cell。
- `--fanin-depth <0-99>`、`--fanout-depth <0-99>`：Focused neighborhood 的独立深度，`0` 表示关闭该方向。
- `--port <0-65535>`：本机端口；传 `0` 让操作系统自动选择空闲端口；`--no-open`（兼容旧名 `--no-browser`）禁止自动打开浏览器。

Node/Python 还支持用于脚本或 EDA 外层封装的会话管理：

```bash
node tools/serve.mjs start --netlist ./results/top.v --port 0 \
  --state-file ./results/ngb-session.json --no-open
node tools/serve.mjs status --state-file ./results/ngb-session.json
node tools/serve.mjs stop --state-file ./results/ngb-session.json
```

Python 只需将命令头替换为 `python3 -u tools/serve.py`。`start` 可以省略以保持旧命令兼容；`stop` 只根据状态文件验证并关闭对应进程，不按端口号搜索或杀进程。

ready 行不包含网表、时序或 Cell Config 原文，例如：

```json
{"event":"ready","host":"127.0.0.1","port":4173,"url":"http://127.0.0.1:4173/?startup=1","startup":{"netlist":"design one.v","timing":"timing one.txt","cellConfig":"cells.json","module":"top","focus":"u0","faninDepth":1,"fanoutDepth":2}}
```

文件不可读、Cell Config schema 非法、module/focus 与 Node 启动时加载的网表不匹配，或参数越界时，启动器在监听端口前输出明确错误并以非零状态退出。可运行 `npm run test:launcher` 验证 Node/Python 端到端协议。

没有启动输入时页面加载内置示例。可以打开或拖入 `.v`、`.sv`、`.txt` 网表、`.json` layout Golden 和 `.log` timing 日志；鼠标不在输入框中时，也可以直接按 `Ctrl+V`，程序会自动识别剪贴板中的文件或文本。对于一小段临时网表，从顶部 `Import` 选择 `Paste netlist` 后粘贴文本即可立即画图。

## 快速输入与层次浏览

1. 点击“打开网表”、将文件拖到页面，或在页面上直接粘贴 Verilog 文本，均可快速载入网表。
2. `Paste` 文本框适合复制一段小型 structural Verilog 后立即查看，不需要先保存成本地文件。
3. 拖放和全局粘贴会自动区分 Verilog、layout Golden 与 LocResyn timing；同时提供多个文件时，会先载入网表，再应用与之配套的 Golden 和 timing。
4. 使用 `More > Save Golden` 保存当前 layout Golden；先载入对应网表，再使用 `More > Load Golden` 恢复布局。Golden 必须与目标 module 和网表内容匹配。
5. 层次化网表中的子 module 实例可通过双击进入其 module 定义；使用 Module 下拉框可随时切换到其他 module。
6. 展开左侧 `Module hierarchy` 可查看完整实例路径并点击切换 module；关闭列表不会持续构建层次树。

## 示例文件

- `examples/two_equivalent_style_modules.v`：基础 resyn/Flex 双 module compare 示例。
- `examples/hierarchical_escaped_compare.v`：包含 escaped hierarchical module、port、net 和 Flex 配对的真实结构示例。
- `examples/hierarchical_escaped_timing.txt`：与 hierarchical compare 示例配套的 LocResyn timing 数据。
- `examples/large_buffer_chain_1024.v`：Stage 4 千级 cell 大图和 bounded cone smoke 示例。

大图文件由以下命令确定性生成：

```powershell
node tools/generate-large-example.mjs
```

`large_buffer_chain_1024.v` 是 1024 级严格串行链，Fit Whole 时会呈现为一条很细的全局概览。滚轮放大会根据画布宽度自动提高最大倍率；也可以搜索 `u_buf_512` 等 instance，视图会直接居中并放大到可读的 cell 尺寸。实际分析建议优先从 output 打开 bounded fanin cone。

## Single View 使用方法

1. 载入 structural Verilog，然后从 Module 下拉框选择 module。
2. 点击 node 或 wire，在 Selection 面板查看连接关系；点击其中的 net、Connected、Fanin 或 Fanout 项可快速选中并居中对应对象。选中长 net 后可拖动画布追踪到远端，平移不会取消高亮，单击空白处才会清除选择。
3. 双击子 module 实例可直接跳转到对应 module 定义。
4. 使用 Whole 查看整图；搜索未绘制 cell 会进入或追加到 Focused，Fanin/Fanout depth 分别控制两侧上下文。搜索结果的 `+ Focus` 和 `Add selected` 追加 root，`Set selected as Focused` 替换全部 roots。
5. 使用 `Show aliases` 控制 assign alias 是否显示。
6. 点击 Adjust 后可拖动节点；使用 `More > Save Golden` 保存布局，使用 `More > Load Golden` 恢复与当前网表匹配的布局。
7. 使用 `More > Export SVG` 导出当前完整 module 或局部 schematic。

## Compare View 使用方法

1. 加载至少包含两个 module 的网表，在 Single View 中先选中作为左侧基准的 module。
2. 点击顶部 `Compare` 进入对比模式。系统会优先推荐同名前缀及 `_Flex`、`_orig`、`_new` 后缀的配对 module。
3. 在 Module Compare 面板选择 Left 和 Right，然后点击 `Apply` 应用新的组合。
4. 进入后顶部按钮会显示为 `Single`；点击它或面板中的 `Single` 均可退出对比模式，不会执行 Fit。
5. Layout 默认为 `Top / Bottom`（上下）；可切换为 `Left / Right`（左右）。切换布局后两侧视图会自动 Fit。
6. `Sync pan / zoom` 默认开启：在任一视图缩放或平移时，另一侧使用相同变换。关闭后可单独操作两侧。
7. 点击 `Fit` 会同时重置两侧视图。
8. 点击任一侧的同名 port、net 或 cell，会在两侧高亮对应对象；port/cell 会自动居中聚焦。
9. `Sync Focus roots` 默认开启；在一侧追加、移除或清空 root 时，会对另一侧的匹配 cell 执行同类操作，无匹配对象时只修改当前侧。
10. 在 `Output cone` 中选择两侧共有的 output，例如内置示例的 `historical_output_01`，即可同时显示两侧 fanin cone。Depth 控制 cone 深度，选择 `Whole module` 返回整图。
11. Design 面板显示两侧 cell count、gate kind count、logic depth 粗估、max fanout、差值和 unmatched 数量。

## 大图与布局功能

1. `Layout` 默认选择 `Native Layered H08`；失败依次尝试 `ELK Layered (Experimental)`、`Simple Layered`，最终失败后停止重试。ELK 已 vendored，运行时不联网；取消任务不触发降级。
2. `Fanout hubs` 默认开启：fanout 不少于 8 的同源 net 使用共享 hub，减少重复长干线。
3. 结构分组折叠已退出产品范围；mapped 基线、性能优化和新交互均按完整图、Search-first 或 Focused 设计。旧 session/golden 中的折叠字段仅作兼容读取。
4. 可见节点与连线总量达到 400 后使用分批 SVG 渲染，状态栏显示 rendering 进度；最终画面仍包含完整 wire bridge、label 和命中区域。
5. 缩放低于 0.65 时自动隐藏 pin、net、metadata 和 timing 文字，放大后恢复。
6. 当前网表文本保存在浏览器 `sessionStorage`；刷新同一标签页会恢复网表和工作状态，关闭标签页后由浏览器清理。
7. ELK 模式支持混合 Adjust：ELK 生成基础布局，手动位置/尺寸覆盖只修改目标节点，相连 edge 自动进行 Manhattan 重布线；Reset 恢复 ELK 自动坐标。
8. Wire/Cell spacing 可用滑块或数字输入；数字会吸附到最近的 4 的倍数。连接 top/bottom pin 时会保留可辨认的最后转角。

## 结构差异高亮

Compare View 使用启发式结构对比，不进行逻辑等价或形式等价证明。

- 绿色实线表示两侧可建立基础对应关系：同名且方向一致的 port、同名 net，或两侧都存在的 gate kind。
- 红色虚线表示当前仅在一侧存在或无法建立上述对应关系的对象：unmatched port/net，以及 gate kind 只在一侧出现的 cell。
- 点击对象产生的橙色高亮表示当前选择，与绿色/红色的结构分类含义不同。
- port 对齐以规范化名称和方向为依据；net 对比以名称为依据；cell 目前只比较推断出的 gate kind，不自动匹配内部 instance 或拓扑子图。
- logic depth 根据图中最长 cell 路径粗估；max fanout 根据单个图节点的最大出边数计算。
- 因此红色代表“需要关注的结构差异候选”，不代表电路一定不等价；绿色也不代表对象在逻辑或拓扑上完全等价。

## 测试

```powershell
npm test
npm run test:docs
npm run test:launcher
```

Linux 单文件的 CMake/HTTP/Tcl 测试单独通过 `ctest --test-dir build/linux --output-on-failure` 运行，
不会在浏览器运行时或普通 clone 时安装 Python/Tcl 依赖。

测试覆盖 parser、cell/pin inference、graph extraction、layout/routing、timing annotation、搜索、对象检查、cone、alias、module compare、provider、结构简化、session 和 SVG 渲染。

## 项目结构

现行边界见 [架构说明](docs/ARCHITECTURE.md)。已实现的多领域工作台设计见
[可扩展工作台架构](docs/architecture_evolution.md)，迁移与审计证据见 [阶段 7 计划](docs/STAGE_7_PLAN.md)。
后续的层次追踪、Cell/Net Focused、可切换标准门符号、大图交互与 Compare 按需加载见 [阶段 8 计划](docs/STAGE_8_PLAN.md)。
测试用内存 AIG 已验证扩展边界，但生产级 AIG 输入仍不是正式产品功能。

```text
docs/                 路线图、阶段计划、架构和设计规范
examples/             示例输入与输出
src/analysis/         cone、alias、对象连接和 module compare 分析
src/app/              浏览器入口、工作区组合与兼容投影
src/application/      Document/ViewSession、commands、jobs 和 Compare 协调
src/bootstrap/        静态领域注册与产品组装
src/contracts/        ObjectRef、领域、查询和视图契约
src/diagram/          中性显示图、共享 view pipeline 与测量契约
src/domains/netlist/  Netlist feature、领域投影、Timing/Cell Config/Golden 用例
src/foundation/       无领域含义的 identity、结构值与图/几何基础能力
src/infer/            无 Liberty 的 cell/pin 推断规则
native/               Linux 单文件启动器、嵌入资源和 CMake 安装
src/layout/           H08/ELK/Simple provider、节点几何、routing 和 snap
src/netlist/          Netlist IR 与 graph extraction
src/parser/           Structural Verilog tokenizer/parser
src/persistence/      session/startup/source identity 等版本化 codec
src/platform/         浏览器下载与存储等副作用适配
src/render/           SVG 渲染与独立 SVG 导出
src/search/           设计对象索引与搜索
src/timing/           LocResyn timing 解析与图标注
src/ui/               Selection、Timing 和 Adjust 面板
tests/fixtures/       小型测试网表
tests/unit/           单元测试
tools/                本地开发工具与大图示例生成器
tools/eda/            Tcl 启动、状态查询与安全关闭 helper
```

## 当前限制

- 只支持 structural Verilog 常用子集，不是完整 Verilog/SystemVerilog 前端。
- 不解析 Liberty `.lib`，复杂或定制 cell 可能需要手动修正 pin direction。
- Balanced/Folded 深层 DAG 布局仍是实验性遗留方向；当前大图主要通过 ELK、Search-first 和有限深度 Focused 浏览，不再新增 group collapse 能力。
- Compare 是名称、gate kind 和图统计驱动的启发式分析，不提供形式等价或逻辑等价证明。
- 内存 AIG 样例只用于验证架构扩展性；尚未提供生产级 AIGER 导入、AIG 浏览界面或等价分析。

详细路线图见 [docs/PLAN.md](docs/PLAN.md)；大图基线见 [阶段 4](docs/STAGE_4_PLAN.md)，当前工作台架构与审计证据见 [阶段 7](docs/STAGE_7_PLAN.md)，下一阶段产品计划见 [阶段 8](docs/STAGE_8_PLAN.md)。
