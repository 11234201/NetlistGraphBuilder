# Yosys C++ 进程内 Provider 参考

**内部仓接入**请先跑[从零开发 NGB 插件](../../../docs/design/internal_ngb_plugin_tutorial.md)的独立小宿主。交给内部 AI 时使用[可复制的任务指令和 P0–P8 实施计划](../../../docs/plans/internal_ngb_plugin_ai_implementation.md)。真实宿主、数据库映射与性能需在内部环境另行签收。

这是独立的 Linux/C++17 示例：宿主主线程直接读取 `RTLIL::Design`，发布不可变 DTO 快照；后台 HTTP 线程只读快照。插件不调用 `write_json`、不导出临时网表、不经 NGB Verilog Parser。内部 C++ 工具接入同等只读网表/历史能力时，主要替换 **DB 提取器**与**宿主命令/生命周期入口**；真实 STA 查询还需要单独接入自己的时序数据和能力声明。

本目录不被 `src/`、`native/`、默认 `npm test`、Linux 单文件程序或 Windows 离线发布包引用。运行时只需要 C++17 标准库、POSIX sockets 和宿主；核心独立构建不需要 Yosys。Node/Python/浏览器仅用于可选验收。

协议来源是 [Provider v1](../../../docs/design/live_data_provider_contract_v1.md)、[Snapshot 扩展](../../../docs/design/provider_snapshot_extension_v1.md) 和现有 JS codec。开发阶段、实测结果与未通过目标记录在[执行计划](../../../docs/plans/yosys_cpp_inprocess_plugin_plan_2026_12.md)及[工作日志](../../../docs/progress/work-log.md)。Python 首档保留在[上级目录](../README.md)。不要将结构映射理解为形式等价，也不要把开源工具示例视为内部工具已接入的证明。

迁移前先读[五项修复](../../../docs/progress/yosys_cpp_plugin_execution_2026_12.md#迁移前修复与复验)及[快照共享与内存复验](../../../docs/progress/yosys_cpp_plugin_execution_2026_12.md#快照共享与内存验收)。独立、插件、ASan/UBSan 和 TSan 配置各需通过 6 个 CTest。历史测量保留原始版本和样本量，不能用早期成功结果替代当前门禁。

## 1. 独立编译与测试

从仓库根执行，构建目录使用忽略目录 `dc_runs/`。推荐在 `mfs-remote` 的项目副本执行；SDK、构建输出和原始日志留在服务器。

```sh
cmake -S examples/yosys_adapter/cpp_plugin -B dc_runs/yosys_cpp_core \
  -DCMAKE_BUILD_TYPE=Debug -DNGB_BUILD_YOSYS_PLUGIN=OFF
cmake --build dc_runs/yosys_cpp_core -j2
ctest --test-dir dc_runs/yosys_cpp_core --output-on-failure
```

关闭 Yosys 插件及 `NGB_PROVIDER_BUILD_TESTS` 时只生成库。现有 CMake 仍创建 `ngb_provider_snapshots` 静态库，精简源码时须保留 `SnapshotExtension.hpp` 与 `SnapshotExtension.cpp`。默认 `-Wall -Wextra -Wpedantic`；测试与核心都不依赖第三方 C++ 库。

独立目标为 `ngb_provider_core` 和 `ngb_provider_snapshots`；后者链接前者。默认 CTest 包含 `CoreTests`、`HttpTests`、`EncodedQueryTests`、`CatalogLockTests`、`HierarchyTests`、`SnapshotTests`，普通构建单项超时 30 秒，配置 `NGB_SANITIZER` 后单项为 120 秒。测试超时与取消延迟目标分别计量。

插件必须使用**同一份 Yosys 安装/构建对应的 SDK、编译器和 ABI**。仅有 `yosys` 可执行文件并不代表已安装头文件。示例环境是 Yosys 0.53、GCC 11.4；路径需按实际安装设置：

```sh
cmake -S examples/yosys_adapter/cpp_plugin -B dc_runs/yosys_cpp_build \
  -DCMAKE_BUILD_TYPE=RelWithDebInfo -DNGB_BUILD_YOSYS_PLUGIN=ON \
  -DYOSYS_CONFIG=/path/to/matching/yosys-config \
  -DYOSYS_INCLUDE_DIR=/path/to/matching/sdk/root
cmake --build dc_runs/yosys_cpp_build -j2
ctest --test-dir dc_runs/yosys_cpp_build --output-on-failure
/path/to/yosys -Q -T -m "$PWD/dc_runs/yosys_cpp_build/ngb_provider.so" -p 'help ngb_provider_start'
```

`YOSYS_INCLUDE_DIR` 应直接包含 `kernel/yosys.h`。CMake 从 `yosys-config --cxxflags` 读取宿主配置，移除其优化/警告/语言版本选项，再统一使用 C++17 与本目录警告选项；SDK ABI defines 同时传给核心和使用者，避免 `std::string`/容器跨库 ABI 不一致。核心关闭插件时不会读取 SDK 配置。

## 2. 启动、发布与停止

token 只通过环境变量传递；不要放在 Yosys 命令、URL、启动器参数或浏览器配置里。下面的 shell 变量由 Python 标准库生成，Python 不是插件运行依赖：

```sh
export NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
/path/to/yosys -m "$PWD/dc_runs/yosys_cpp_build/ngb_provider.so"
```

在 Yosys 主线程 shell 中执行：

```text
read_verilog examples/yosys_adapter/edge_cases.v
hierarchy -top adapter_top
proc
ngb_provider_start -retain 8 -bytes 268435456 -source-pass proc
ngb_provider_status
opt
ngb_provider_publish -source-pass opt
techmap
abc
ngb_provider_publish -source-pass abc
ngb_provider_stop
```

`NGB_PROVIDER_READY` 只包含 `127.0.0.1`、随机端口和 revision。四条命令的控制记录均立即 flush，便于 Tcl/进程管道按序读取。NGB 启动器继承同一 token，使用 `--provider http://127.0.0.1:<port>` 接入；浏览器通过既有同源代理访问，不能直接取得上游 token。

| 命令 | 参数与行为 |
| --- | --- |
| `ngb_provider_start` | 捕获真实 rev 1 后启动服务；`-retain 1..128` 默认 8，`-bytes 1024..1073741824` 默认 256 MiB，`-source-pass` 为有界来源标签 |
| `ngb_provider_publish` | 主线程提取当前 DB，成功时产生下一 revision；`-source-pass` 只标记本次真实来源，不执行 pass；`-hold-ms 0..3000` 仅为 owner 诊断 busy 的控制 |
| `ngb_provider_status` | 输出是否正在监听、端口与已提交 revision；不输出 token 或 DB 内容 |
| `ngb_provider_stop` | 取消在途查询、关闭连接、join 全部后台线程，再释放目录；重复执行安全；重新 start 会建立新的服务会话 |

插件不替主线程执行 `hierarchy`、`proc` 或 `memory_collect`。存在 RTLIL processes 或未收集 memories 时明确拒绝捕获，并保留 live DB 与既有快照；可在宿主主动完成相应 pass 后重试。没有隐式 `design -push-copy` 派生快照。

**busy 仅覆盖显式发布的提取窗口**，以及 owner 测试用的 hold 窗口。Yosys 主线程执行其他 pass 时，后台可以继续读取之前的不可变版本；插件不会自动跟踪每一个 DB 写操作。内部工具若要求整个优化事务期间 busy，应由其唯一 DB owner 在该事务边界持有 `SnapshotCatalog::WriteGuard`，并在成功提交后发布，不能让 HTTP 线程探测或锁住私有 DB。

## 3. 可复用层与替换层

| 文件/边界 | 所有权 | 内部仓迁移方式 |
| --- | --- | --- |
| `Json.hpp` | 有界 JSON value、UTF-8/UTF-16 预算、解析、受检编码与只读对象字段投影 | 可独立使用；完整 envelope 与投影对象共用值数/文本/深度/字节预算 |
| `SnapshotModel.hpp` | `Snapshot`、异常与取消 token | `m_modules` 保存 canonical module name → 完整 Module DTO；不是宿主裸指针容器 |
| `SnapshotCatalog.hpp` | 单设计版本目录、冻结句柄、FIFO 保留与 busy | 直接复用；由唯一主线程发布；保留数与字节预算集中配置 |
| `Provider.hpp/.cpp` | 七核心 RPC、订阅、参数/作用域校验、请求登记与诊断 | 可接内部命令入口；扩展通过窄 handler 注入，不反向导入宿主 SDK |
| `SubgraphTracer.hpp/.cpp` | module-local、方向感知、有界 cone/path | 可复用当前能力；内部跨层/精确 pin/bit 引擎须另实现并准确协商能力 |
| `LoopbackHttpServer.hpp/.cpp` | localhost HTTP、鉴权、连接预算、SSE、停止 | 可独立接入宿主；服务线程不调用宿主 logger 或 DB |
| `SnapshotExtension.hpp/.cpp` | 可选历史目录和结构映射 | 独立扩展层；不向七核心协议混入未协商方法 |
| `YosysRtlilExtractor.hpp/.cpp` | RTLIL → DTO 提取 | 替换为 `DesignDB` 遍历器；保持 canonical 身份、位序、空连接与参数 |
| `YosysPluginEntry.cpp` | 四条宿主命令、环境 token、全局生命周期、失败 owner | 替换为内部 Shell/API 注册与工具退出 hook |

`Snapshot` 在主线程构造，`SnapshotCatalog::Publish(Snapshot)` 按值接收；目录只向外返回 `shared_ptr<const Snapshot>`。`Acquire(revision)` 后立即释放目录锁，图遍历、DTO 拷贝、JSON 编码和网络发送在锁外进行。目录不会根据请求修改模块、做 layout 或调用综合 pass。

HTTP 使用 `Provider::HandleEncoded(request)`，直接取得完整 JSON-RPC 响应体。`includeLeafCells=true` 的 `design.getModuleGraph` 在共用的请求校验和作用域解析后，持有该版本的 `shared_ptr<const Snapshot>`，对原模块只读编码，并合并本次请求的 `occurrencePath/rootModuleName`；不为每次查询复制、再释放整份模块树。`Json::DumpWithObjectFieldProjection` 仍执行完整 JSON 编码与 envelope 预算检查。实现不缓存序列化正文。相邻版本可以共享内容完全相同的只读数组。对已冻结数组的副本调用可写 `AsArray()` 会先分离数据，详见第 5 节。

`Provider::Handle(request)` 继续返回独立的 `Json` 值；摘要过滤、trace 和其他方法保留各自的 owned 结果路径。两个入口共用 `HandleRequest` 的参数校验、请求登记、分发、错误归属和清理。`EncodedQueryTests` 核对两入口逐字节/解析结果一致、不同 occurrence/root 的隔离、四类 JSON 预算、跨淘汰句柄和在途取消。

Yosys 提取器使用 `SigMap` 处理别名，稳定选择端口/命名 wire/内部 wire 的 canonical 来源，保留四态常量、拼接顺序、上下标方向、匿名名字、参数化模块、黑盒与显式空连接。wide bus 的临时位索引仅持有稳定名字的 view，不逐位复制完整标识符；内部仓也应避免“长名字 × 位数”的中间内存放大。

混合别名保留完整声明，只按 RTLIL offset 顺序输出连续非 identity 片段；自身 canonical 位不生成 `x=x`，避免额外驱动与别名自环。分段产生的重复名称在构造记录/引用前按原 JSON 的值数、UTF-16 文本和编码字节预算精确预扣；完整模块仍在发布边界验证，不引入更小的私有阈值。

| 内部 DB 信息 | DTO 字段 | 必须保留的含义 |
| --- | --- | --- |
| 设计生命周期身份/提交号 | `designId/sourceRevision` | 单会话设计身份稳定；每次成功提交单调递增；失效版本返回 `STALE_REVISION` |
| 模块定义/实例 occurrence | module `canonicalId`、cell `moduleName/isHinst`、`occurrencePath/rootModuleName` | 模块名与实例路径分开；路径是 canonical 分量数组，不能按 `/` 拆名字 |
| canonical 标识符/显示拼写 | `canonicalId/displayName/escaped` | 不从 UI 文本倒推身份；保留转义标量名中的方括号 |
| port/net 声明范围 | `range/signalSpan` | 标量 null；单 bit vector、正反序、非零/负起点按 DB 实际证据处理；不从名字猜范围 |
| 单元 formal pin 与连接 | `pins`、`connections[].cellId/pinId/signal` | 显式 direction；未知方向合法；空连接用 null；黑盒不伪造内部逻辑 |
| 压缩连接表达式 | reference/constant/concat/repeat | 位序和四态常量准确；先检查预算，再建立逐位临时索引 |
| 绑定参数 | `parameterBinding` | 有序且稳定；数值字串须明确字面量语义，避免二进制被当十进制 |
| STA 数据 | `timing.getOverlay` | 必须同版本、`staRunId/corner/mode/unit`；没有数据不编造 slack |

## 4. 内部宿主嵌入方式

可以使用同一目录的 CMake 目标；纯核心嵌入时关闭 Yosys 插件和独立测试，给相对路径设置专用 binary directory：

```cmake
set(NGB_BUILD_YOSYS_PLUGIN OFF CACHE BOOL "" FORCE)
set(NGB_PROVIDER_BUILD_TESTS OFF CACHE BOOL "" FORCE)
add_subdirectory(path/to/cpp_plugin "${CMAKE_BINARY_DIR}/ngb_provider")
target_link_libraries(internal_tool PRIVATE ngb_provider_core)
# 需要历史目录/结构映射时，再链接 ngb_provider_snapshots 并注入扩展 handler。
```

`Provider` 的扩展 handler 在构造时注入，之后保持不变；没有 handler 时，核心拒绝两个快照方法并且不声明 `revisionSnapshots/cellMapping`。需要扩展时链接 `ngb_provider_snapshots`，按下列方式构造（相关类型分别来自 `SnapshotCatalog.hpp`、`Provider.hpp`、`SnapshotExtension.hpp`）：

```cpp
ngb::SnapshotCatalog catalog;
ngb::Provider provider(catalog,
    [&catalog](const std::string& method, const ngb::Json& params,
               const ngb::RequestCancelToken& cancelToken) {
        return ngb::DispatchSnapshotExtension(catalog, method, params, cancelToken);
    });
```

生命周期顺序按 `ProviderRuntime` 实现复用：目录 → Provider → Server；退出时先 `Server.Stop()`，再析构 Provider、目录与宿主 DB。配置诊断 sink 必须先于 `Start()`。不要 detach 线程，不能让命令插件卸载早于线程 join。一个已经停止的 Server/Provider 对象不复用；创建新 runtime 以隔离 SSE IDs、取消状态和新 token。

主线程的最小流程是：

```cpp
// 在唯一 DB owner 线程；整个提取过程不保存到后台的 DB 裸指针。
std::uint64_t revision;
{
    ngb::SnapshotCatalog::WriteGuard guard(catalog);
    auto snapshot = ExtractInternalDesign(designDb); // 内部仓实现
    revision = catalog.Publish(std::move(snapshot));
}
// busy 已释放，再广播提交事件。通知失败不能回滚真实已提交 revision。
server.PublishRevision(revision);
```

`WriteGuard` 用于单一 writer，不能嵌套或由多个线程并行持有。内部工具的 DB 锁、工具退出 hook、STA job owner 与 ECO 写命令仍归宿主维护；HTTP/RPC 面只读，禁止把 shell 执行能力接进去。通用层的当前图快照不支持跨进程复用宿主 SDK 对象地址。

当前 `Provider.cpp` 仍使用示例 provider 名称，并固定返回 Yosys 的空 timing overlay。内部 STA 接入须替换这部分查询实现，提供真实同版本 `staRunId/corner/mode/unit` 和记录，再声明实际支持的能力；替换 DB 提取器不会自动获得 STA 支持。不要根据示例行数承诺固定的代码复用比例。

## 5. 预算、取消与事件恢复

迁移快照共享实现时，请用同一版本的 `Json.hpp` 重编通用层、宿主适配和所有直接使用该类型的 C++ 模块。`Json` 的存储类型已变，旧对象文件不能混用。HTTP/JSON-RPC 的格式和语义保持不变。

发布时，`SnapshotCatalog` 先给模块写入本版标识并校验 JSON，再与上一版同一模块的同名非空数组逐值比较。只有键、顺序、值类型、嵌套内容和浮点零符号都一致时才共享只读数组。变化的字段独立存储。数组不持有旧快照，淘汰后仅有在途读者能继续持有旧版本。比较、冻结和旧版析构均在读者使用的互斥锁外完成。

宿主交出右值后应放弃原容器的可写引用。读取已发布数据请通过 `const Json&` 访问。修改副本时，非 const 的 `AsArray()` 会创建私有副本。带取消令牌的大数组复制应使用 `CopyJsonChecked`，避免无检查的深拷贝。各版仍按完整逻辑数据计费，估算包含只读数组的管理开销。接近字节上限时可能更早触发 FIFO。相邻版本若频繁改写整个数组，内存收益会变小。

| 项目 | 当前参考值/语义 |
| --- | --- |
| 目录 | 默认 8 个版本、256 MiB 保守估算预算；按 revision FIFO 淘汰，不是 LRU；单个超预算快照拒绝提交 |
| 在途内存 | 旧 shared_ptr 可以跨淘汰继续有效；其存活、DTO 拷贝、序列化缓冲和宿主 DB **另计峰值**，保留预算不是进程 RSS 上限 |
| JSON | 32 MiB/次、深度 64、1,000,000 个值、文本 8,388,608 UTF-16 units、单字符串 65,536 units；完整 envelope 也要满足预算 |
| 查询 | `maxNodes` 最大 50,000，深度最大 64；连接性/映射工作另有固定总预算，不随规模无限重试 |
| HTTP | 仅 `127.0.0.1:0`；头 16 KiB、请求体 1 MiB、响应 32 MiB；接收和单次发送有 5 秒 deadline |
| 并发 | 总活动连接最多 32，SSE 最多 8，普通 RPC 计算最多 23，保留计算余量供取消；容量超限明确 HTTP 503；慢请求也占连接预算 |
| SSE | 保留 128 个 revision events；`Last-Event-ID` 按事件序号恢复；未来 ID 返回 400，已淘汰游标返回 409；流中落后于窗口则关闭，重连后显式告知刷新基线 |
| 请求身份 | string/numeric RPC ID 类型区分；trace 的 `requestId` 是取消 alias；同 ID 的活跃请求不能覆盖彼此 |
| 停止 | `CancelAll()` 阻止迟到登记；读写循环使用 poll；停止会打断慢客户端并 join 全部线程 |

`design.cancelRequest` 只取消对应查询，不能中断综合 pass 或修改设计。遍历循环和 `CopyJsonChecked` 定期检查共享 `atomic<bool>`，受检 DTO 复制每 64 个值检查一次，返回标准 `CANCELLED`；已经完成的 ID 可以返回 `cancelled=false`。取消不是新的错误。大 DTO 拷贝/编码和宿主调度同样影响尾延迟，不能把“每 64 次检查”写成未经测量的 ≤100ms 承诺。开发中保留了接受取消后 292ms 的失败样本；消除不可取消深拷贝后的 Release 回归实测复制/在途取消均为 0ms（毫秒粒度），该样本不代表所有工作负载的上界。

`HandleEncoded` 的取消登记与快照句柄都覆盖整个受检编码过程。编码器每 64 个 JSON 值检查取消；完成候选后再清理登记，并二次检查已接受的取消。被取消的候选正文不会提交。编码超预算时，由请求 owner 保留原始编码异常、请求 ID 与 revision 上下文，记录一次 `provider.response-budget` warning，返回 `BUDGET_EXCEEDED`。

目录只在发布成功后递增版本号，按顺序淘汰最早的版本。`Acquire` 利用保留版本连续这一条件直接定位共享句柄。移植到允许跳号或任意删除历史版本的宿主时，应保留独立的连续发布序号，或改用显式索引。不要把宿主提供的稀疏 ID 直接当下标。

层次查询按稳定的广度优先顺序重放游标，队列借用不可变定义并共享路径前缀。只复制本页节点，复制前计算完整响应预算，包括 JSON-RPC ID、路径、绑定和转义后的字节。游标收发都以 4,096 个 UTF-16 单元为限，HTTP 仍按字节限流。若 `truncated=true` 且 `nextCursor=null`，应提示结果不完整，避免从头重复请求。单个节点无法返回时会收到 `BUDGET_EXCEEDED`。

提取器在构造连接、引用、拼接和别名之前累计检查两组数组的开销，完整模块还要通过目录校验。超额发布保留上个版本。路径查询先按位确定可达性，再保留相关赋值及其依赖。不连通的完整结果不携带无关赋值，合法的纯赋值路径仍可见。

Linux 宿主的后台诊断对管道和终端使用独立非阻塞描述符，对 socket 使用单次非阻塞写。日志接收端阻塞或关闭时允许丢弃该条诊断，不能阻塞停止或更改原 RPC 结果。普通文件沿用宿主的偏移与追加语义，磁盘 I/O 没有硬实时保证。

SSE 事件只表示新版本可用，不能直接把旧画布的数据或 timing 覆盖成新 revision。客户端先提示 stale，再由显式刷新/Compare 取得相应快照。SSE 断开、HTTP 503 或 busy 不会使已发布版本失效。

## 6. 当前能力与明确限制

- 支持层次分页、独立模块/occurrence DTO、module-local cone/path、空 timing overlay、revision events，以及协商后的历史目录/结构 mapping。
- 不执行 STA，不广告数值 timing 能力。`timing.getOverlay` 返回 `yosys-no-sta-rev-*` 的同版本空 overlay；内部 STA 宿主需真实填充所有 run/context/version 字段。
- 不广告 `traceOrderedPath`。非空 `through` 明确拒绝，不能静默删掉检查点后返回成功。
- 当前 tracer 使用 cell/port 顶点，不提供精确 pin/bit-state 路径。pin-specific roots、port bit checkpoint 等不能保真的查询明确拒绝。跨层请求只在本模块计算，并给出层次/黑盒不透明边界，不声称完成内部跨层图遍历。Pin 穿墙导航和跨层 UI 导航沿用产品各自边界。
- Yosys 已在 RTLIL 中归一化的原始语法不能凭空恢复。例如 descending `[0:0]` 与 scalar 在普通 wire 元数据相同的情况下，示例与 Python 首档保持同样的表示；内部 DB 若有明确 vector 标记，应在自己的提取器中保留它。
- mapping 依据 canonical 名字、类型/参数/声明/连接和稳定网位证据，支持 added/removed/replaced/rewired/restructured 及 1:N/N:M 分组。不比较不同快照的临时数值 bit ID；不确定项保留给保守 fallback，不声称等价或逐单元功能证明。
- 使用 POSIX/Linux transport；Windows 离线 NGB 无需此插件，也不通过本示例引入 SDK 依赖。

## 7. 失败归属与恢复

所有对外错误文本固定且有界；不 dump 请求体、RTL、完整 DTO、宿主 SDK `what()` 或凭证。通用层 sink 接收安全结构记录与原始 `std::exception_ptr`；后者保留在进程内，内部宿主可在 debugger/可信诊断边界检查，不能直接序列化到浏览器。此实现不虚构 C++ stack trace。

| 场景 | 对外结果 | 记录 owner 与恢复 |
| --- | --- | --- |
| 空 DB/缺 hierarchy/process/memory 未降级 | 命令失败，固定诊断 code | 主线程 `yosys.provider.start/publish` 记录原异常类型与位置；DB/已发布版本保留；用户主动完成对应 pass 后重试 |
| 环境 token 不合法/绑定失败/start 失败 | 命令失败；不输出凭证 | 生命周期入口记录失败；未完成的 runtime 析构并停止，既有 runtime 不被替换 |
| HTTP Bearer token 缺失或不匹配 | HTTP 401 | 预期鉴权结果不产生 error 噪声，不输出凭证 |
| 写窗口争用 | JSON-RPC `PROVIDER_BUSY` | request owner 的有界 warning，带 request ID；显式重试 |
| 版本/目录游标失效 | `STALE_REVISION` | warning；刷新历史目录或选择仍保留版本，不偷换当前数据 |
| 单快照超额/连接性/编码超限 | `BUDGET_EXCEEDED` 或合法 truncated result | 保留旧版本；编码预算保留原 RPC ID；内部调整预算前先记录峰值与影响 |
| 对象/scope 不存在 | `OBJECT_NOT_FOUND` | request owner 返回明确失败；禁止猜别名、跨 occurrence 兜底或扩展精确 pin 查询 |
| JSON/参数/HTTP framing 非法 | 标准 JSON-RPC 错误或 HTTP 400/413/415/431 | 固定安全说明；不把恶意请求全文写入日志 |
| 慢客户端/容量用尽 | HTTP 408/503 或已开始响应的连接关闭 | 预期传输结果不产生 error 噪声；关闭连接后可显式重试 |
| 正常空图/无路径/取消 | 合法空结果或 `CANCELLED` | 不产生 error；取消不提交迟到结果 |
| publish 后通知失败 | revision 继续有效 | 主线程 warning 标记 `snapshotCommitted=true`；不能因 SSE 失败伪装提交回滚 |
| listener 致命故障 | 状态清为未监听、取消在途工作 | transport owner 保留原异常一次；`Stop()` 仍 join 已退出线程并回收 fd；重新创建 runtime |
| sink 自身失败 | 保留原操作结果 | sink 调用受保护，不递归报告、不覆盖原异常；浏览器用现有 Process Log sanitizer/JSONL |

宿主主线程可以使用 Yosys logger；后台通过有界单条 stderr write 记录，避免跨线程调用 Yosys logger。请求诊断只附已验证的 `documentRevision/fromRevision/toRevision`，不拿最新 revision 替换失败请求的历史版本。示例还会在记录序列化后遮蔽 credential 的 JSON 拼写，防止请求 ID 故意复制 token 后进入日志。浏览器侧的真实 Log 详情和 JSONL 验证由可选浏览器验收完成，不能只检查 `console.error`。

## 8. 复现验收与性能实验

独立 sanitizer 构建不加载普通 Yosys binary，避免把不匹配的 sanitizer 插件装入未配置的宿主：

```sh
cmake -S examples/yosys_adapter/cpp_plugin -B dc_runs/yosys_cpp_asan \
  -DCMAKE_BUILD_TYPE=Debug -DNGB_BUILD_YOSYS_PLUGIN=OFF \
  -DNGB_SANITIZER=address,undefined
cmake --build dc_runs/yosys_cpp_asan -j2
ctest --test-dir dc_runs/yosys_cpp_asan --output-on-failure

cmake -S examples/yosys_adapter/cpp_plugin -B dc_runs/yosys_cpp_tsan \
  -DCMAKE_BUILD_TYPE=Debug -DNGB_BUILD_YOSYS_PLUGIN=OFF -DNGB_SANITIZER=thread
cmake --build dc_runs/yosys_cpp_tsan -j2
ctest --test-dir dc_runs/yosys_cpp_tsan --output-on-failure
```

真实宿主集成使用现有 JS codecs、DTO→IR、默认 `AnchorLayered`、SVG 与 Compare。

集成和 benchmark 脚本会调用 Yosys 的 `-c` Tcl 模式及 PATH 中的 GNU `stdbuf -oL`，因此宿主需启用 Tcl，测试环境需有 coreutils。它们默认调用 `python3`，可用 `NGB_PYTHON=/path/to/python3` 覆盖；benchmark 还使用 `ps` 统计自有进程树 RSS。插件正常加载与服务不依赖这些验收工具。

```sh
node --test examples/yosys_adapter/cpp_plugin/tests/*.test.mjs

NGB_YOSYS_BINARY=/path/to/yosys \
NGB_YOSYS_PLUGIN="$PWD/dc_runs/yosys_cpp_build/ngb_provider.so" \
NGB_YOSYS_BROWSER=1 NGB_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs NGB_CHROME=/path/to/chrome \
node examples/yosys_adapter/cpp_plugin/tests/plugin_e2e.mjs

NGB_YOSYS_BINARY=/path/to/yosys \
NGB_YOSYS_PLUGIN="$PWD/dc_runs/yosys_cpp_build/ngb_provider.so" \
node examples/yosys_adapter/cpp_plugin/tests/alias_runs_e2e.mjs

python3 examples/yosys_adapter/cpp_plugin/tests/alias_budget_smoke.py \
  --yosys /path/to/yosys --plugin "$PWD/dc_runs/yosys_cpp_build/ngb_provider.so"

python3 examples/yosys_adapter/cpp_plugin/tests/long_signal_smoke.py \
  --yosys /path/to/yosys --plugin "$PWD/dc_runs/yosys_cpp_build/ngb_provider.so"

NGB_YOSYS_BINARY=/path/to/yosys \
NGB_YOSYS_PLUGIN="$PWD/dc_runs/yosys_cpp_build/ngb_provider.so" \
node examples/yosys_adapter/cpp_plugin/tests/benchmark_repetitions.mjs
```

完整验收使用 Linux 的普通 Release 宿主及可读的 `/proc`。上面的 `plugin_e2e.mjs` 自动调用 `cancel_smoke.py`、`diagnostic_pipe_smoke.py` 和 `connection_budget_smoke.py`。它们分别验证在途 HTTP 查询取消、日志出口阻塞和关闭、512 MiB 地址空间内的重复标识符与信号展开。单独复现时可使用与 `long_signal_smoke.py` 相同的两个命令行参数。对故障排查用的单独样本，仍应保留每次退出码和诊断。

验收时应检查以下结果。

- CTest 的 trace、复制、编码和层次查询从发出取消开始计时。真实 HTTP 测试只发送一个大查询，从首次被接受的取消发送前计时，直到原查询完整响应解析结束，要求 `CANCELLED` 且不超过 100 ms。内存检测和线程检测的 CTest 日志出现 sanitizer 错误也会判失败。
- `CatalogLockTests` 让读者与发布者并行，记录 100,000 次完整 `Acquire` 的 p50、p95、最大值和系统负载。计时包括等待、查找及释放锁，p95 必须低于 10 µs。它是读者持锁时间的保守上界，不能推断每一次调度延迟。
- 50 路读取与 20 次发布重叠时，graph 和 trace 各自必须成功返回正确版本的真实节点。只有明确的 busy 或 HTTP 503 进入相应计数，无法归因的连接错误直接失败。真实 revision 事件触发旧 overlay 的新鲜度检查。数值 STA 用独立的 `npm run test:live-provider` 覆盖。
- 浏览器必须通过 Show Path 发起跨层请求、显示不透明黑盒边界，并在真实宿主停止后保留 Compare 画布及视角。在 Process Log 和导出的 JSONL 中核对原始请求、断连诊断和脱敏。未启用浏览器的运行不满足这项验收。

浏览器分支通过 `NGB_YOSYS_BROWSER=1`、`NGB_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs`、`NGB_CHROME=/path/to/chrome` 启用。产物位于 `dc_runs/phase4_yosys_cpp_plugin/`，包括验收 JSON、离线 SVG、浏览器截图与导出的日志；不提交这些生成文件。`long_signal_smoke.py` 通过 memfd 生成 65,530 字符标识符 × 65,536 位 bus，只限制普通 Yosys 子进程地址空间为 512 MiB，不能用于 ASan 宿主。

性能实验分别测量**已缓存快照查询**与**重新捕获/发布**，不要把 Python 每次导出的捕获成本算到其缓存查询上。使用同机、同样本、同 pass、同保留数，预热后交错采样 20 次；记录 nearest-rank p50/p95、payload、RSS、实际负载和所有原始样本。RSS 是采样时自有进程树 RSS 求和（Python 包含常驻 Yosys 子进程，共享页可能重复计入），不是进程峰值。≥50% 查询延迟降低是实验目标；未达标按实测记录，不能写成已兑现优势。

正式验收用 `tests/benchmark_repetitions.mjs` 连续执行五轮原 `benchmark.mjs`。每轮保持 1,024 个单元、双方 16 版、C++ 1 GiB 预算以及 20 次交错查询和 20 次交错发布。每轮必须同时满足以下条件。

- 完整 HTTP 查询到客户端 JSON 解析结束的 C++ p50 严格低于 Python p50 的一半。
- 预热后和发布后，C++ 进程树 RSS 都严格低于同轮 Python 与常驻 Yosys 子进程在内的进程树 RSS。
- 两次采样的宿主和常驻子进程身份一致，逐 PID 数值之和等于原始总数。缺样、身份不符、退出异常和任一比较持平都会导致失败。请直接指定实际解释器和 Yosys 可执行文件，脚本按 Linux `ps comm` 检查名称。

检查 `dc_runs/phase4_yosys_cpp_plugin/repetitions-*/acceptance.json` 中的 `status`、逐轮 `meetsStrictTarget`、`meetsRssTarget` 和 `rssTargets`。报告保留原始进程树、每轮报告路径、脚本、插件、Python 源码及输入指纹。单次实验中的 `target50PercentMet` 只描述查询目标。详见[内存与性能复验](../../../docs/progress/yosys_cpp_plugin_execution_2026_12.md#快照共享与内存验收)。

`tests/QueryProfile.cpp` 是独立阶段分析工具，读取实际模块 DTO 后区分模块复制、完整编码、析构、`HandleEncoded` 与 HTTP 收完正文的成本。其结果不包含 JavaScript 客户端解析，不能替代公平基准。

默认产品回归在仓库根运行 `npm run test:brief`、`npm run test:architecture`、`npm run test:docs`。综合网表按[发布验收说明](../../../docs/release_acceptance.md)注册一次 manifest，之后只需运行 `npm run test:mapped-cases`。它先跑 47 个严格 mapped 用例，再自动跑 47 个设计的 proc、coarse、mapped 共 141 份网表，Bus 和 Bits 共 282 项。验收时分别核对 47/47 和 282/282。缺失输入会使验证失败。

单独排障时，`npm run test:mapped-hard` 只跑前 47 项，`npm run test:netlist-stages -- --full` 只跑完整三阶段矩阵。完整矩阵保持全图、每项 45 秒、零硬违规和禁止布局回退，详见[三阶段报告](../../../docs/reports/netlist_stage_regression.md)。正式 `npm run test:release` 也要求这两组网表证据。可选的 C++ 插件及其宿主、浏览器测试仍独立运行。

## 9. 迁移交付清单

先对照[迁移前复核](../../../docs/progress/yosys_cpp_plugin_execution_2026_12.md#迁移前复核)中的历史反例与[修复后的验证](../../../docs/progress/yosys_cpp_plugin_execution_2026_12.md#迁移前修复与复验)。在内部宿主重做层次分页的临时内存、诊断管道阻塞时的停止行为、无路径结果和 Unicode 游标测试。

内部仓接入应保留：固定的 DB/工具版本与 SDK 来源；DTO 字段映射；单 writer/退出生命周期图；真实样本的 canonical/位序/空连接/黑盒测试；无 STA 等能力声明；busy/stale/cancel/预算/诊断失败矩阵；并发与 sanitizer 证据；同版本 Compare mapping 证据；可复现命令和原始日志位置。

本目录没有 vendored Yosys 源码或第三方 C++ JSON/HTTP 库。Yosys SDK 与目标宿主的授权、ABI 和发行材料分别按其实际依赖处理；此示例不会改变上游许可。仓库根目前没有统一 `LICENSE` 文件，因此迁移时需要由代码所属仓确认可复用授权范围，不能从“参考实现”字样推导许可。Windows 包内现有 vendored ELK 的许可边界保持原样。

## 10. 首轮实测与未达目标（历史基线）

以下保留首次交付时的证据；后续优化独立追加验收，不覆盖这些样本。完整命令、节点提交、两轮检视与原始日志位置见[执行与验收记录](../../../docs/progress/yosys_cpp_plugin_execution_2026_12.md)（2026-12-11–12）。

| 验收 | 实际结果 |
| --- | --- |
| 独立与 sanitizer | Release、ASan/UBSan、TSan 各 3/3 CTest；无 SDK 构建独立运行 |
| 真实宿主 | Yosys 0.53 真实综合 pass；Python 同阶段全 DTO 对照；50 路持续 graph/trace 与 20 次发布；七 RPC/订阅/两快照方法/Compare |
| 真实工作台 | 层次/Overview、参数化 Pin 双向导航、Snapshots1/5 的 SVG/Canvas、真 busy/stale 保留旧 Compare、实际 Log 详情和 JSONL38 rows；零源文件请求和凭证泄漏 |
| 取消/长名 | 取消旧样本292ms未达标后修复，Release 复制/在途样本0ms；65,530字符×65,536位在512MiB地址空间内 peak RSS约35MiB |
| 默认产品门禁 | 架构与文档通过；完整 npm 3536 pass/1 fail/1 skip，唯一未改 Overview 50ms 阈值远端111.65ms，Windows轻量同文件10/10；保留失败，不放宽阈值 |
| 公平性能 | 1024单元/双方16保留版/20次交错采样；查询p50两轮改善50.72%/48.24%，尚未稳定达到50%目标。最终C++123.28ms/Python238.19ms，发布127.55/474.28ms |

C++ 首轮发布后进程树 RSS 约291MiB，Python+Yosys约128MiB。该表示优先便于审查和迁移，不宣称内存更省；内部仓可在保持 DTO/不可变快照边界后换成紧凑索引/类型化存储。当前保留数、字节预算、在途连接与缓冲峰值必须一起调优。

## 11. 性能例外后续复验（2026-12-12）

`cf1962b7` 的只读投影编码已通过 Release/ASan/UBSan/TSan 各4/4和完整真实工作台验收。随后连续五轮原公平基准的查询p50改善为 **59.65%、61.41%、58.01%、59.02%、66.44%**，每轮均严格超过50%，无重试/筛样；原脚本、插件、Python基线、输入/载荷指纹及每份20个原始样本均核验。

完整命令、p50/p95、RSS、原始日志与Overview独立收口状态见[后续执行记录](../../../docs/progress/yosys_cpp_performance_followup_2026_12.md)。首轮历史失败不覆盖；该性能结论限于原1024单元/16保留版的固定验收样本与记录环境。

后续集成提交 `b6eb5ab4` 在更新的Python/DTO及低负载环境下，完整五轮改善为53.96%/52.33%/47.14%/48.33%/48.23%，仅2/5达标，该批性能未签收，随后继续优化共享编码器；不能用上面的历史五轮或平均值代替本批失败。Overview原50ms断言及完整单测已通过，完整三阶段矩阵在 `b6eb5ab4` 和产品源码 `2ae59310` 各通过282/282，全部通过原45s、完整路由/SVG、源IR不变及禁止fallback断言；最新产品单测3574 PASS/0 FAIL/1平台SKIP。后续并行frontend变更不包含在这两个冻结验收点内。

最终C++ `6fe90843` 在保留全部校验/预算/取消的基础上追加bulk Quote和仅core的内联隐藏；Release、ASan/UBSan、TSan各4/4，302个SDK导出保持不变。正式新批次 `repetitions-wHpFjE` 的五轮查询p50改善为 **50.243733%、53.974782%、55.123847%、54.161251%、51.632706%**，全部严格>50%，原20样本和SHA由独立reviewer重算。最小裕量仅0.243733个百分点，结论限于既定样本/环境；不替代内部实际样本复测。

观测修复 `613275d7` 已完成两轮审查、32/32 focused及两轮完整真实浏览器复验（含提交后复测），均使用同一插件。以原reader的真实消费EOF/envelope及精确UI提交scope证明图已加载，CDP取消事实保持原样；没有额外读取或RPC。Pin双向、Snapshots1/5 SVG/Canvas、真busy/stale保图、原异常Log/JSONL39条/secret0/source0和clean退出均通过，旧失败不覆盖。两项例外按原门槛收口，源码组合、命令、原始日志与三阶段两轮282结果见上述后续记录；产品回归冻结2ae59310，后续并行frontend变更单独验收。
