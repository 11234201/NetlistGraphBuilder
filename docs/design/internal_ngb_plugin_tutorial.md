# 在内部 EDA 工具中开发 NGB 插件

实现 C++ 与 Tcl 双向联动时，从[统一交接说明](internal_ngb_handoff.md)开始。小宿主编译完成后可直接进入[Tcl 练习二](internal_ngb_tcl_tutorial.md)，把点击事件与实际发布的版本对应起来。

给负责综合数据库、STA 或工具命令的 C++ 开发者。目标是让 Netlist Graph Builder（NGB）直接读取内部工具在某个阶段发布的设计，随后再读新旧两版，整个过程不导出临时网表。本文基于 NGB `a923a22d` 的 Linux/C++17 参考实现。内部数据库以下统称 DesignDB，具体类名、锁、命令和加载方式需要在内部仓核实。

**准备交给内部 AI 时**，把本文和[内部 AI 实施计划](../plans/internal_ngb_plugin_ai_implementation.md)放在同一份获准使用的 NGB 参考树里。计划开头提供可直接粘贴的任务指令。开发者可从下面的练习开始。已经跑通参考实现的团队可直接看第 3 节。

## 1. 先弄清插件装在哪里

插件装进持有 DesignDB 的综合或 STA 工具。NGB 自带浏览器界面、启动器代理、协议校验和显示管线。启动器与插件在同一台机器、同一可达的回环网络内运行，浏览器可以通过[已有远程工作台](../guide/08-remote-workbench-and-eda.md)连接。

```text
内部宿主的唯一写线程                  内部宿主的后台读线程
读 DesignDB → 复制结构数据 → 提交 revision → 按 revision 取不可变快照
                                     ↑ POST /rpc       ↓ GET /events (SSE)
                             NGB 启动器回环代理，持上游 Bearer
                                     ↕ /api/provider/...
                             已配对的浏览器 → DTO 校验 → Netlist IR → 画布
```

- **发布数据**由宿主控制。综合完成后显式捕获，查询线程只读取已发布版本。自动监听每次 DB 修改会引入不完整中间态。
- **操纵工作台**可复用 [Tcl / Python Shell](../guide/11-shell-bidirectional-workflow.md)。把画布选区回传到工具是另一条经配对授权的通道。Provider 上不开放执行命令、综合、ECO 或任意脚本接口。
- 若产品只需打开已有文件，先用现成启动器。需要保留版本、在内存中追踪、精确方向或时序时，再为持有这些事实的工具编写 Provider。禁止在 HTTP 线程上直接遍历可变 DB。

## 2. 从零跑一遍最小宿主

**完成标志**是看到 `a → u0 → y`，一次故意失败后仍能读第 1 版，第 2 版把 BUF 换成 INV，第 3 版淘汰第 1 版并返回 `STALE_REVISION`。练习使用真实 C++ 目录、HTTP 服务、扩展和 NGB 校验器。仅有一个合成的小模块，无需 Yosys 或私有 SDK。

在 NGB 源码或配套练习包的根目录开一个独立的 Linux Bash 会话，逐段执行。需要 CMake 3.20 或更高版本、支持 C++17 的编译器、pthreads、awk、Node.js（验证使用 24）和 Python 3 标准库。不要开启命令回显。任一步失败先停下排查。工作目录 `$b` 位于 `dc_runs/` 下。保持目录相对位置不变，探针从 `dc_runs/<单层目录>/` 导入 `src/`。

### 2.1 编译独立核心，确认六项测试通过

材料分三层。仅有 `examples/yosys_adapter/cpp_plugin/` 可编译 C++ 和做六项 CTest。2.3 起的 JS 探针还需要根 `package.json`、`src/contracts/`、`src/domains/netlist/provider_ir_adapter.js` 及所有传递依赖。2.4 另需 Node 启动器和工作台静态资源。建议保留完整 NGB 源码树或配套的练习包。

```bash
# 在 NGB 根目录的同一个 Bash 会话内执行
set +x
umask 077
mkdir -p dc_runs
b=$(mktemp -d dc_runs/ngb_tutorial.XXXXXXXX)
p=examples/yosys_adapter/cpp_plugin
cmake -S "$p" -B "$b/core" -DCMAKE_BUILD_TYPE=Debug \
  -DNGB_BUILD_YOSYS_PLUGIN=OFF -DNGB_PROVIDER_BUILD_TESTS=ON
cmake --build "$b/core" -j2
ctest --test-dir "$b/core" --output-on-failure --no-tests=error
```

### 2.2 提取本文附录并链接

以下命令提取文末唯一的 C++ 和 JS 代码块。检查 2.1 输出确实为 6/6 后再执行。也可以直接将两个代码块分别保存到指定文件。静态库链接顺序是扩展在前、核心在后。

```bash
doc=docs/design/internal_ngb_plugin_tutorial.md
awk '{sub(/\r$/, "")} /^```cpp$/{copy=1;next} /^```$/{copy=0} copy' "$doc" >"$b/DemoHost.cpp"
awk '{sub(/\r$/, "")} /^```js$/{copy=1;next} /^```$/{copy=0} copy' "$doc" >"$b/check_host.mjs"
test -s "$b/DemoHost.cpp" && test -s "$b/check_host.mjs"
c++ -std=c++17 -Wall -Wextra -Wpedantic -I"$p" "$b/DemoHost.cpp" \
  "$b/core/libngb_provider_snapshots.a" "$b/core/libngb_provider_core.a" \
  -pthread -o "$b/DemoHost"
```

### 2.3 启动宿主，先在命令行验证第 1 版

```bash
NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
export NGB_PROVIDER_TOKEN
coproc DEMO { exec "$b/DemoHost"; }
host_pid=$DEMO_PID
demo_read() {
  read -r -t 10 port revision <&"${DEMO[0]}" &&
  test "$revision" = "$1" &&
  node "$b/check_host.mjs" "$port" "$1"
}
demo_read 1
```

应打印 `PASS 1 retained [ 1 ]`。练习用 Bash 协进程提供独立的控制管道，宿主的标准输出只写端口和已提交版本。探针通过真实 `POST /rpc` 校验能力、版本目录、图、连接、IR 和错误包，还主动篡改一个测试副本的 pin，确认校验器拒绝。生产环境删除此控制管道和所有故障注入。

### 2.4 可选，接入真实工作台

有 NGB 启动器、页面资源及浏览器时执行本段。缺少 UI 资源时跳过本段和对应的启动器停止命令。不要把本机的回环地址改成公网监听。

```bash
export NGB_LOG_DIR="$PWD/$b/launcher_logs"
node tools/serve.mjs start --no-open --no-interactive --port 0 \
  --state-file "$PWD/$b/ngb.state" --provider "http://127.0.0.1:$port" &
gui_pid=$!
```

等待 `event=ready`，在可信本机浏览器打开其中的 `pairUrl`。它含一次工作台配对所需的凭据，勿复制到日志或 AI 对话。生产环境只让宿主和代理使用上游 `NGB_PROVIDER_TOKEN`。本练习的直连探针也会读取它。工作台使用独立配对凭据。确认底部 Live 显示 `displayed rev 1`，顶层 `top` 中可见端口 `a`、`y` 和实例 `u0`。等首图加载完成再继续。

### 2.5 触发失败，再发布真实变化

```bash
printf '%s\n' reject  >&"${DEMO[1]}" && demo_read 1
printf '%s\n' publish >&"${DEMO[1]}" && demo_read 2
```

第一条命令故意移除候选模块，应出现一次 `OBJECT_NOT_FOUND`，仍打印 `PASS 1`。第二条应打印 `PASS 2 retained [ 1, 2 ]`。这次探针会读取两版并分别核实 BUF 和 INV。

若已开工作台，新版本事件到达后，显示版本仍是 1，旁边出现 `revision 2 available`。点击 **Refresh design**，确认显示版本变成 2。打开 **Snapshots** 查看两版。在下一次发布前完成所需的历史比较，因为本练习仅保留两版。

### 2.6 停止工作台，再检查淘汰并退出

仅在 2.4 启动过工作台时先执行以下命令。

```bash
node tools/serve.mjs stop --state-file "$PWD/$b/ngb.state"
wait "$gui_pid"
unset NGB_LOG_DIR
```

所有路径都要执行以下命令。第三版恢复 BUF，保留列表为 `[2, 3]`。探针还会请求第 1 版并核对过期错误，此时可能看到演示用后台诊断。若中途失败，跳过第三次发布，仍对存活的本次宿主发送 `stop` 并等待退出。

```bash
printf '%s\n' publish >&"${DEMO[1]}" && demo_read 3
printf '%s\n' stop >&"${DEMO[1]}"
wait "$host_pid"
unset NGB_PROVIDER_TOKEN
```

## 3. 换成内部宿主

### 3.1 确定构建和替换范围

从[参考目录](../../examples/yosys_adapter/cpp_plugin/README.md)出发，先核实源码复用许可和宿主插件 ABI。能加载共享模块时沿用宿主的插件注册接口。只能静态链接时，复用同一组对象，在宿主的命令初始化及退出钩子里挂接。非 Linux 宿主需单独评估回环传输和线程模型。

| 参考文件或目标 | 内部仓的处理 |
| --- | --- |
| `Json.hpp`、`SnapshotModel.hpp`、`SnapshotCatalog.hpp` | 保留 JSON、快照和目录边界，显式设置自己的设计身份。所有使用 `Json` 的 C++ 模块必须一起重编 |
| `Provider.*`、`SubgraphTracer.*`、`LoopbackHttpServer.*` | `ngb_provider_core` 的主体。复用请求登记、校验、取消、模块内追踪和回环服务。核对产品能力、身份与 STA 适配 |
| `SnapshotExtension.*` | 提供目录与结构映射。现有 CMake 会创建该库，即使关闭 Yosys 和测试也要带上这两个文件。运行时通过构造参数注入，未注入时不声明这两项能力 |
| `YosysRtlilExtractor.*` | 阅读算法后用真实 DesignDB 提取器替换。对应练习的 `CaptureDemo`，不要把固定 JSON 搬入正式实现 |
| `YosysPluginEntry.cpp` | 对照 `ProviderRuntime`、启动、发布、停止与诊断代码，用宿主的真实注册机制替换。宿主 SDK 仅进入这一层和提取器 |
| `tests/` 与 `CMakeLists.txt` | 保留独立测试。裁剪移植包若不含测试源，消费库时显式关闭 `NGB_PROVIDER_BUILD_TESTS`，验收仍需在完整测试树执行 |

参考 [CMake 嵌入方式](../../examples/yosys_adapter/cpp_plugin/README.md#4-内部宿主嵌入方式)。宿主已有目标名、编译选项或 ABI 约束时，以它们为准。注意清理四处示例绑定，包括 `m_designId` 默认值、`providerName`、`yosys-no-sta-rev-*` 以及 `yosys-structural-*` 映射组 ID。扩展回调仅接管历史目录和映射，不能用它替代 STA 接口。

### 3.2 把 DesignDB 翻译成模块 DTO

先画出一条真实连线，从实例的 formal pin 反查连接表达式、信号声明与端口方向。内部 AI 应填出“DB 类型和读取函数 → 真实样本值 → DTO → 反例测试”四列，再实现提取器。结构数据按定义存放，作用域按查询绑定。

| 从宿主读什么 | 写到哪里 | 最容易出错的例子 |
| --- | --- | --- |
| 会话、顶层、定义、阶段 | `m_designId`、`m_topModules`、`m_modules`、`m_sourcePass` | 同一设计生命周期中 ID 稳定。替换设计需新会话和身份。定义表键等于模块 `canonicalId`。目录在成功提交时写入 `designId/sourceRevision` |
| 规范身份、显示名、转义事实 | `canonicalId/displayName/escaped` | 不从显示名拆层次。一个含斜线的实例名仍占 `occurrencePath` 的一个数组元素。转义名里的方括号不代表位选 |
| 层次实例、参数特化 | `isHinst/moduleName/parameterBinding`、形式引脚 `pins` | 同一子定义的两个实例用不同路径。不同参数导致的定义差异须有不同规范定义 ID。叶单元用 `isHinst:false`，无子定义时 `moduleName:null` |
| 端口、网、位序 | `ports/nets`、`direction`、`range`、`signalSpan` | 标量用 null，单比特向量保留原下标，如 `[5:5]` 用 `{msb:5,lsb:5}`。升序声明不倒置。切片 `bus[5:2]` 用 `{signalId:"bus",left:5,right:2}`。同名 port/net 的范围和转义必须相符 |
| 单元、引脚、实际连接 | `cells[].pins` 和 `connections[].cellId/pinId/signal` | 每条连接必须指向已声明的实例和 pin，同一 pin 至多一条连接。未连用 `signal:null`，未知方向用 `unknown`，不要当输入或常量 0 |
| 表达式、连续赋值 | `reference/constant/concat/repeat` 和 `assigns[].lhs/rhs` | 常量保留 `01xz`，拼接顺序和切片方向由 DB 的逻辑位序决定。左值只允许引用或其拼接。保留别名与真实 BUF 的区别 |
| 不透明对象与不完整结果 | `blackbox`、`diagnostics`、追踪 `boundaries` | 可以给出真实边界 pin。未知内部连通性不能伪造成贯通路径。没有路径是合法空结果，超预算才按契约返回截断或错误 |

定义模板的 `occurrencePath` 设为 `[]`，不固化某个查询的 `rootModuleName`。例如从 `top` 进入实例 `u_left` 的子定义 `lane_w8`，请求的 `moduleName` 是 `lane_w8`，`rootModuleName` 是 `top`，`occurrencePath` 是 `["u_left"]`。兄弟实例不能串用缓存。多顶层时显式传根。缓存键还需包含设计、版本和查询粒度。

### 3.3 实现发布事务

1. **启动**。在 owner 线程取得安全读取窗口，构造目录、Provider 和 Server。先装诊断回调，再捕获并提交第 1 版，然后启动监听。失败时释放候选对象，不输出就绪记录。
2. **提取**。在 DB 一致性边界内将对象转成独立持有的数据。释放 DB 锁后不留下迭代器、裸指针或指向 DB 的字符串视图。若宿主不允许后台读取，所有 DB 访问都留在 owner 线程。不要持 DB 锁等待 HTTP、浏览器或 UI。
3. **提交**。按参考做法用单 writer 的 `WriteGuard` 包住提取和提交。它仅设置目录忙态，不能代替 DB 锁。先检查引用、方向、层次、位宽和预算，再 `Publish(std::move(candidate))`。目录能检查元数据、编码和保留预算，完整图语义仍需用 [JS 校验器](../../src/contracts/data_provider.js)对照。
4. **通知**。离开 guard 后调用 `PublishRevision`，因为内部会重新 `Acquire`。提交前失败不消耗版本。提交后通知失败只记警告并标明已提交，客户端可重新读取 `design.getInfo`。严禁重发一次提交来补通知。
5. **读取和释放**。查询固定该版 `shared_ptr<const Snapshot>`，锁外计算、编码、发送。相邻版本完全相同的顶层数组可共享，计费仍按每版完整数据。大副本走 `CopyJsonChecked`。停止先取消和 join，再释放 Provider、目录与 DB。重启使用新的 runtime 和凭据。

### 3.4 接入启动器与协商能力

真实工具复用 2.4 的启动命令，将 `$port` 替换为本次就绪记录中的端口，状态文件使用本次私有目录。上游基址只填回环地址和显式端口，不加路径、凭证、查询串或尾斜杠。单独实现传输时，遵守[核心协议](live_data_provider_contract_v1.md)及[快照扩展](provider_snapshot_extension_v1.md)。

| 工作台实际动作 | 宿主需要回应 | 适配时必须验证 |
| --- | --- | --- |
| 连接、识别设计 | `provider.getCapabilities`、`design.getInfo` | `ngb-provider/1.0`、`protocolVersion:"1.0"`、`readOnly:true`。只声明真实可用能力 |
| 打开模块或展开层次 | `design.getModuleGraph`、`design.getHierarchy` | 普通请求用 `revision`，结果用 `sourceRevision`。测试无根的定义请求、显式根的实例请求、叶单元过滤、分页和 64/65 模块分界 |
| Focused、Show Path 和取消 | `design.traceSubgraph`、`design.cancelRequest` | 当前客户端让追踪的外层 ID 与 `params.requestId` 一致。参考服务也支持两个不同的 ID 作为同一次查询的取消标识。取消用新外层 ID 指向原请求。参考 tracer 只做模块内追踪，没有有序 through 和任意跨层穿透 |
| 时序 | `timing.getOverlay` | 无 STA 时不声明数值能力，保留同版本空结果。真实 STA 按设计、版本、根、实例、运行、corner、mode 和单位核验，旧报告不能给新图着色 |
| 通知和搜索 | 可选 `events.subscribe`、`GET /events`、`design.searchObjects` | 参考 C++ 支持版本事件。搜索、忙闲事件和显式 `lazyModuleGraph` 需另做。SSE 事件序号与设计版本分别维护 |
| Snapshots / Compare | 扩展 `design.listRevisions`、`design.getRevisionMapping` | `ngb-provider-snapshots/1.0` 使用[独立校验器](../../src/contracts/provider_snapshot_extension.js)。映射的 `from/to` 均用 `sourceRevision` 并带根、模块、实例路径。N:M 保持分组，结构对应不证明功能等价 |

当前 [NGB 按需加载入口](../../src/application/provider_lazy_loader.js)在声明 `lazyModuleGraph` 或模块数超过 64 且具备 `hierarchy` 时先取顶层目录。它对首个顶层请求一级、100 项、空父路径、`cursor:null`。仅用小设计验证 `getModuleGraph` 会漏掉这条路径。

## 4. 联调失败时先看哪一层

| 现象 | 先查什么 | 通过条件 |
| --- | --- | --- |
| 直连成功，工作台连不上 | 启动器是否和宿主共享回环地址及 token，是否打开本次 `pairUrl`，是否用了旧状态文件 | 错 token 时上游拒绝，正确配对时走同源代理。业务错误用 HTTP 200 携带 JSON-RPC error，上游非 2xx 可能被代理转成 502 |
| HTTP 200 却没有图 | 用附录探针分别检查请求、响应和 IR，检查 ID、版本、根、连接端点与位序 | 结果或错误二选一。无效引用触发具体字段错误，旧图保留 |
| 展开看错实例或 Compare 混版 | 检查定义 ID、完整路径、参数变体、缓存键和目录游标 | 无效对象返回 `OBJECT_NOT_FOUND`，淘汰返回 `STALE_REVISION`。不替换成最新版 |
| 更新之后一直 busy 或收不到事件 | 检查 guard 生命周期、提交与通知顺序、事件重播窗口 | 忙时 `PROVIDER_BUSY`。通知失败后已提交版本仍可读，丢失事件时能重新同步 |
| 内存增长或取消过慢 | 区分 DB、目录、在途旧版、编码与连接缓冲；检查逐位展开、隐式数组复制和取消检查点 | 先算预算再分配。超限返回合法部分结果或 `BUDGET_EXCEEDED`。已接受的取消返回 `CANCELLED` |
| 退出卡住 | 检查 SSE、阻塞日志、在途查询、join 与动态库卸载顺序 | 宿主退出后没有后台线程、监听端口或悬挂回调 |

正式实现中，拥有操作的边界记录一次结构化诊断。保留 operation、code、请求与版本、作用域、失败发生在提交前后、原始异常在可信边界内的引用。工作台核对 Process Log 和 JSONL。不得记录 token、配对 URL、完整 DTO、源设计或未经脱敏的 SDK 异常。空结果、主动取消和已被新任务取代的请求不报错。诊断出口阻塞或异常不能改变业务结果。详见[日志规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

## 附录 A · DemoHost.cpp

本例把失败注入限制在本地控制管道，诊断只输出固定摘要。生产版要使用本仓[诊断约束和失败矩阵](../../examples/yosys_adapter/cpp_plugin/README.md#7-失败归属与恢复)，接入原始异常和非阻塞、有界的诊断出口。

```cpp
#include "LoopbackHttpServer.hpp"
#include "Provider.hpp"
#include "SnapshotExtension.hpp"
#include <cstdlib>
#include <iostream>
#include <stdexcept>
#include <utility>
using namespace ngb;

Snapshot CaptureDemo(bool invert) {
    Snapshot s;
    s.m_designId = "demo-session";
    s.m_topModules = {"top"};
    s.m_sourcePass = invert ? "invert" : "buffer";
    auto m = Json::Parse(R"({
      "canonicalId":"top","displayName":"top","escaped":false,
      "occurrencePath":[],"parameterBinding":[],"diagnostics":[],"assigns":[],
      "ports":[
        {"canonicalId":"a","displayName":"a","escaped":false,"direction":"input","range":null,"signalSpan":null},
        {"canonicalId":"y","displayName":"y","escaped":false,"direction":"output","range":null,"signalSpan":null}],
      "nets":[],
      "cells":[{"canonicalId":"u0","displayName":"u0","escaped":false,
        "type":"BUF","isHinst":false,"moduleName":null,"parameterBinding":[],
        "pins":[{"canonicalId":"A","displayName":"A","escaped":false,"direction":"input","range":null},
                {"canonicalId":"Y","displayName":"Y","escaped":false,"direction":"output","range":null}]}],
      "connections":[
        {"cellId":"u0","pinId":"A","signal":{"kind":"reference","canonicalId":"a","displayName":"a","escaped":false,"signalSpan":null}},
        {"cellId":"u0","pinId":"Y","signal":{"kind":"reference","canonicalId":"y","displayName":"y","escaped":false,"signalSpan":null}}]
    })");
    if (invert) m.At("cells").AsArray().front()["type"] = "INV";
    s.m_modules.emplace("top", std::move(m));
    return s;
}

int main() try {
    const char* token = std::getenv("NGB_PROVIDER_TOKEN");
    if (!token || !*token) throw std::invalid_argument("missing token");
    SnapshotCatalog catalog(2);
    Provider provider(catalog, [&catalog](const auto& method, const auto& params, const auto& cancel) {
        return DispatchSnapshotExtension(catalog, method, params, cancel);
    });
    LoopbackHttpServer server(provider, catalog, token);
    auto sink = [](const Json&, std::exception_ptr) {
        std::cerr << R"({"operation":"demo.background","event":"diagnostic"})" << '\n';
    };
    provider.SetDiagnosticSink(sink);
    server.SetDiagnosticSink(sink);
    auto commit = [&](bool invert, bool reject) {
        SnapshotCatalog::WriteGuard busy(catalog);
        auto candidate = CaptureDemo(invert);
        if (reject) candidate.m_modules.clear(); // 仅练习用的失败注入
        return catalog.Publish(std::move(candidate));
    };
    auto announce = [&](std::uint64_t revision) {
        try { server.PublishRevision(revision); }
        catch (...) {
            std::cerr << R"({"operation":"demo.notify","snapshotCommitted":true})" << '\n';
        }
        std::cout << server.Port() << ' ' << revision << std::endl;
    };
    auto revision = commit(false, false);
    server.Start();
    announce(revision);
    for (std::string cmd; std::getline(std::cin, cmd) && cmd != "stop";) {
        if (cmd != "publish" && cmd != "reject") return 2;
        try { revision = commit(revision % 2 == 1, cmd == "reject"); }
        catch (const ProviderError& e) {
            if (cmd != "reject" || e.m_code != "OBJECT_NOT_FOUND") throw;
            std::cerr << R"({"operation":"demo.publish","code":"OBJECT_NOT_FOUND","snapshotCommitted":false})" << '\n';
            std::cout << server.Port() << ' ' << catalog.CurrentRevision() << std::endl;
            continue;
        }
        if (cmd == "reject") return 3;
        announce(revision);
    }
    server.Stop();
    return 0;
} catch (...) {
    std::cerr << R"({"operation":"demo.host","code":"HOST_FAILED"})" << '\n';
    return 1;
}
```

## 附录 B · check_host.mjs

这是针对合成样本的探针。接入真实宿主后须替换硬编码的身份、端口连接、版本序列和预期单元，并由独立 DB 查询提供真值。不要为了通过探针改宿主数据。

```js
import assert from "node:assert/strict";
import { normalizeProviderRequest, normalizeProviderResponse } from "../../src/contracts/data_provider.js";
import { normalizeSnapshotExtensionRequest, normalizeSnapshotExtensionResponse } from "../../src/contracts/provider_snapshot_extension.js";
import { providerModuleToIr } from "../../src/domains/netlist/provider_ir_adapter.js";

const [port, rev] = process.argv.slice(2);
assert.match(port, /^[1-9][0-9]{0,4}$/);
assert.match(rev, /^[123]$/);
const n = Number(rev), token = process.env.NGB_PROVIDER_TOKEN;
assert.ok(token);
let id = 0;
async function rpc(method, params, expectedError) {
  const extended = method === "design.listRevisions";
  const request = extended ? normalizeSnapshotExtensionRequest : normalizeProviderRequest;
  const response = extended ? normalizeSnapshotExtensionResponse : normalizeProviderResponse;
  const body = request({ jsonrpc: "2.0", id: ++id, method, params });
  const http = await fetch("http://127.0.0.1:" + port + "/rpc", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body)
  });
  assert.equal(http.status, 200);
  const reply = response(method, await http.json());
  assert.equal(reply.id, body.id);
  if (expectedError) return assert.equal(reply.error?.data?.code, expectedError);
  assert.ok(!reply.error, reply.error?.data?.code);
  return reply.result;
}

const caps = await rpc("provider.getCapabilities", {});
assert.ok(caps.readOnly && caps.capabilities.includes("revisionSnapshots"));
const info = await rpc("design.getInfo", {});
assert.equal(info.designId, "demo-session");
assert.equal(info.sourceRevision, n);
assert.deepEqual(info.topModules, ["top"]);
const designId = info.designId;
const page = await rpc("design.listRevisions", { designId, limit: 2, cursor: null });
const retained = n === 1 ? [1] : [n - 1, n];
assert.equal(page.designId, designId);
assert.equal(page.currentRevision, n);
assert.equal(page.nextCursor, null);
assert.deepEqual(page.snapshots.map(s => s.info.sourceRevision), retained);
const params = revision => ({ designId, revision, moduleName: "top",
  occurrencePath: [], includeLeafCells: true });
for (const revision of retained) {
  const graph = await rpc("design.getModuleGraph", params(revision));
  assert.equal(graph.designId, designId);
  assert.equal(graph.sourceRevision, revision);
  assert.equal(graph.canonicalId, "top");
  assert.deepEqual(graph.occurrencePath, []);
  const ir = providerModuleToIr(graph);
  assert.equal(ir.cells[0].instance, "u0");
  assert.equal(ir.cells[0].type, revision === 2 ? "INV" : "BUF");
  assert.deepEqual(graph.connections.map(c => [c.cellId, c.pinId, c.signal.canonicalId]),
    [["u0", "A", "a"], ["u0", "Y", "y"]]);
  const wrong = structuredClone(graph);
  wrong.connections[0].pinId = "undeclared";
  assert.throws(() => providerModuleToIr(wrong), { name: "ProviderDtoError" });
}
if (n === 3) await rpc("design.getModuleGraph", params(1), "STALE_REVISION");
console.log("PASS", n, "retained", retained);
```
