# Yosys C++ 进程内 Plugin 参考实现执行计划（`WP-16b` 第二档）

内部仓移植入口（2026-12-15）　[插件开发教程与独立小宿主](../design/internal_ngb_plugin_tutorial.md) · [内部 AI 任务指令、分步实施和验收](internal_ngb_plugin_ai_implementation.md)。本文记录 Yosys 参考实现，内部工具的交付结论须有独立证据。

> 所属总计划：[eda_platform_hierarchy_and_canvas_plan_2026_12.md](./eda_platform_hierarchy_and_canvas_plan_2026_12.md) · 开发路线：[eda_platform_development_roadmap_and_methods_2026_12.md](./eda_platform_development_roadmap_and_methods_2026_12.md) · 协议契约：[Provider v1](../design/live_data_provider_contract_v1.md) · [Snapshot 扩展 v1](../design/provider_snapshot_extension_v1.md)
>
> 创建日期：2026-12-11 · 收口日期：2026-12-12 · 状态：参考实现及功能验收完成；首轮门禁与性能例外保留于第 11 节，初次优化见[两项例外收口记录](../progress/yosys_cpp_performance_followup_2026_12.md)。核心和发布包对插件保持零依赖。详细步骤与能力口径以第 7–11 节为准。迁移前发现的五项问题与补验结果见[修复记录](../progress/yosys_cpp_plugin_execution_2026_12.md#迁移前修复与复验)。
>
> 2026-12-12 追加 G7 进程树内存验收。最终插件连续两批共十轮通过，查询 p50 降低 64.86%–69.46%，两个采样点 RSS 逐轮均低于 Python。详见[逐轮测量与复验环境](../progress/yosys_cpp_plugin_execution_2026_12.md#快照共享与内存验收)。

---

## 1. 背景、定位与复用价值

目前 `WP-16b` 第一档已在 [`examples/yosys_adapter/`](../../examples/yosys_adapter/README.md) 交付了纯 Python 外部进程版（通过 `write_json /dev/stdout` 管道驱动常驻 Yosys 进程），完成了协议与真实综合数据的端到端验证。

本计划用于交付 **`WP-16b` 第二档：Yosys C++ 进程内动态插件（`yosys -m ngb_provider.so`）**。其核心目标不是替代第一档，而是为**公司内部自研 C++ 综合 / STA 工具接入 NGB** 提供一份 **1:1 同构、可直接照抄骨架的开源 C++ 进程内参考实现**：

1. **真实进程内零落盘直读**：直接遍历 C++ 内存对象 `RTLIL::Design*` / `RTLIL::Module*` / `RTLIL::Cell*` / `RTLIL::Wire*` / `RTLIL::SigSpec`，不写任何临时 `.v` 或 JSON 文件。
2. **真实多线程锁与不可变快照模型**：验证综合主线程写 DB 与后台只读 HTTP/JSON-RPC 线程并发读取、写锁竞争返回 `PROVIDER_BUSY`、版本淘汰返回 `STALE_REVISION` 以及 `std::atomic<bool>` 协作取消。
3. **宿主无关骨架与 DB 适配层严格分离**：将协议、HTTP 回环服务、SSE、不可变快照目录和内存子图追踪封装为 **零 Yosys 依赖的纯 C++17 通用层**。内部仓替换 DB 提取器及宿主命令入口；实际复用比例必须由内部工具适配验收测得，不预先保证 80%。

### 严格隔离红线（不可违背）

- 所有代码与构建脚本仅放在 `examples/yosys_adapter/cpp_plugin/`，**严禁进入 `src/`、`native/`、默认 `npm test`、Linux 单文件 `ngb` 或 Windows 离线发布包**。
- **零第三方 C++ 库依赖**：仅使用 C++17 标准库、POSIX Sockets（Linux）与目标宿主 Yosys 自身头文件（通过 `yosys-config --cxxflags` 获取，已在 `mfs-remote` 实测 Yosys 0.53 开启 `-DYOSYS_ENABLE_PLUGINS -DYOSYS_ENABLE_TCL -std=c++17`）。
- 只读数据面原则：HTTP/RPC 线程绝不修改 `RTLIL::Design*`，绝不触发综合 pass 或 ECO，仅绑定 `127.0.0.1`。

---

## 2. 总体架构与线程/锁模型

```text
┌────────────────────────────────────────────────────────────────────────────┐
│                     Yosys 主进程 (yosys -m ngb_provider.so)                │
│                                                                            │
│  [主线程: Yosys 综合与命令执行]                                              │
│    read_verilog / hierarchy / proc / opt / techmap / abc                   │
│    ├── ngb_provider_start   ──► 捕获 rev 1 快照 + 启动后台回环服务线程       │
│    ├── ngb_provider_publish ──► 置 write_busy=true -> 提取不可变 Snapshot   │
│    │                            -> SnapshotCatalog.Publish(rev N+1)        │
│    │                            -> 置 write_busy=false -> 广播 SSE 事件     │
│    └── ngb_provider_stop    ──► 取消在途请求 + 优雅停止后台线程 + 释放快照    │
│                                                                            │
│                │ 仅通过 SnapshotCatalog (std::mutex 短锁，微秒级) 交互       │
│                ▼                                                           │
│  [后台服务线程: LoopbackHttpServer (127.0.0.1:0, Bearer Token)]            │
│    ├── POST /rpc    ──► Acquire(rev) 拿到 std::shared_ptr<const Snapshot>   │
│    │                    锁外执行：层次分页 / 模块 DTO / 内存子图追踪 / 映射  │
│    │                    循环内检查 cancel_token；写锁争用返回 PROVIDER_BUSY  │
│    └── GET  /events ──► SSE 推送 revision.changed (支持 Last-Event-ID 补发) │
└───────────────────────────────────▲────────────────────────────────────────┘
                                    │ 仅本机 127.0.0.1 + NGB_PROVIDER_TOKEN
                                    ▼
                        NGB 本地代理 (--provider) ──► 浏览器工作台
```

### 关键并发设计要点（供内部 C++ 团队直接借鉴）

1. **绝不在后台线程持有可变 DB 裸指针**：`RTLIL::Design*` 只在主线程的 `ngb_provider_start` / `ngb_provider_publish` 中被读取并拷贝为不可变 `Snapshot`；后台工作线程只读 `std::shared_ptr<const Snapshot>`。
2. **锁内只做句柄交换，锁外做计算与序列化**：`SnapshotCatalog::Acquire(rev)` 仅取得共享句柄，锁外执行图遍历与 JSON 编码。锁耗时 < 10 微秒是测量目标，不能由实现方式直接推定；保留 p50/p95 和环境负载。
3. **有界内存与版本淘汰**：`SnapshotCatalog` 支持配置最大保留版本数（默认 `maxSnapshots = 8`）与字节预算；淘汰旧版本时仅从 `std::map` 移除引用，已在途查询持有的 `shared_ptr` 仍安全有效，后续再请求已淘汰版本返回 `STALE_REVISION`。
4. **协作式取消**：`POST /rpc` 为每个请求生成 `RequestCancelToken`（`std::shared_ptr<std::atomic<bool>>`）登记到活跃请求表；收到 `design.cancelRequest` 时立即置 `true`，`SubgraphTracer` 每扩展 64 个状态检查一次并立即抛出 `CANCELLED`。

---

## 3. 目录与模块划分（明确标注开源复用层 vs 宿主替换层）

交付目录 `examples/yosys_adapter/cpp_plugin/`，模块如下：

| 文件 | 归属层级 | 职责说明 | 内部 C++ 仓迁移策略 |
| --- | --- | --- | --- |
| `SnapshotModel.hpp` | **通用宿主无关层** | `Snapshot`、异常/取消 token、受检复制；模块/单元/线网/连接/范围使用完整契约 Json DTO 表示 | **直接复用** |
| `SnapshotCatalog.hpp` | **通用宿主无关层** | 线程安全 `SnapshotCatalog`（版本递增、按版本 FIFO 淘汰、`STALE_REVISION`、`write_busy` → `PROVIDER_BUSY` 状态管理） | **直接复用** |
| `Json.hpp / Provider.*` | **通用宿主无关层** | 零外部依赖有界 JSON 解析/序列化器与 `ngb-provider/1.0`（7 方法）+ `ngb-provider-snapshots/1.0`（2 方法）协议分发 | **直接复用** |
| `LoopbackHttpServer.hpp/.cpp` | **通用宿主无关层** | 仅监听 `127.0.0.1:0`、常量时间 Bearer Token 校验、连接上限 32、请求头 16 KiB / 响应体 32 MiB 上限、`GET /events` SSE + 环形缓冲、`poll()` 可取消循环 | **直接复用** |
| `SubgraphTracer.hpp/.cpp` | **通用宿主无关层** | 针对不可变 `Snapshot` 的模块内有界 BFS 逻辑锥与取消检查；有序 `through`、精确 pin/bit 与内部跨层追踪明确拒绝或返回不透明边界 | **直接复用当前能力** |
| `SnapshotExtension.hpp/.cpp` | **通用宿主无关层** | 真实历史目录、代际分页和 canonical/稳定输出位结构映射，独立 library 经 handler 注入 | **直接复用当前能力** |
| `YosysRtlilExtractor.hpp/.cpp` | **Yosys 宿主适配层** | 主线程遍历 `RTLIL::Design*`、`SigSpec`、`$paramod`、匿名网、黑盒、空连接；与入口一起构成唯一 SDK 依赖层 | **替换为内部 `DesignDB` 提取器** |
| `YosysPluginEntry.cpp` | **Yosys 宿主适配层** | 注册 4 条 Yosys 命令：`ngb_provider_start`、`ngb_provider_publish`、`ngb_provider_status`、`ngb_provider_stop` | **替换为内部 Shell 命令入口** |
| `CMakeLists.txt` & `README.md` | **构建与迁移文档** | 独立 CMake 构建脚本（支持 `-DYOSYS_CONFIG=...`）与编译/运行/内部迁移对照指南 | 内部仓按自身构建系统接入 |

---

## 4. 分阶段实施路线（`YCP-01` ~ `YCP-05`）

| 阶段 | 任务名称 | 核心产出 | 依赖 |
| --- | --- | --- | --- |
| **`YCP-01`** | 纯 C++17 通用 Provider 骨架与独立单测 | 完成 `SnapshotModel.hpp`、`SnapshotCatalog.hpp`、`Json.hpp / Provider.*`、`LoopbackHttpServer.*`、`SubgraphTracer.*`；编写无需 Yosys 即可运行的 C++ 单元测试（覆盖并发 `Acquire`/`Publish`、`STALE_REVISION`、`PROVIDER_BUSY`、`CANCELLED`、鉴权 401、SSE `Last-Event-ID` 补发） | 无 |
| **`YCP-02`** | Yosys `RTLIL::Design*` 内存提取器与插件入口 | 完成 `YosysRtlilExtractor.*`、`YosysPluginEntry.cpp` 与 `CMakeLists.txt`；在 `mfs-remote`（Yosys 0.53）编译产出 `ngb_provider.so` 并验证 `yosys -m ngb_provider.so` 加载与 4 条命令闭环；处理 `process` 存在时的 `design -push-copy` 安全降级或显式诊断 | `YCP-01` |
| **`YCP-03`** | 快照映射扩展与优化前后 Compare 打通 | 实现 `design.listRevisions` 与 `design.getRevisionMapping`（基于 Yosys 保留线网/单元名与结构指纹输出 `added/removed/replaced/rewired/restructured`），完整支持 `ngb-provider-snapshots/1.0` | `YCP-02` |
| **`YCP-04`** | 真实综合全链路验收与并发压力测试 | 新增可选脚本 `examples/yosys_adapter/cpp_plugin/tests/plugin_e2e.mjs`：用 `yosys -m ngb_provider.so` 对 [`edge_cases.v`](../../examples/yosys_adapter/edge_cases.v) 依次执行 `read_verilog → hierarchy → proc → ngb_provider_publish → opt → ngb_provider_publish → techmap → abc → ngb_provider_publish`，驱动 NGB `--provider` 浏览器完成层次懒加载、Overview、Pin 穿墙、跨层路径、时序新鲜度、`Snapshots` 前后对比及高并发/ASan 压测 | `YCP-03` |
| **`YCP-05`** | 内部 C++ 团队迁移手册收口 | 在 `examples/yosys_adapter/cpp_plugin/README.md` 补充内部 C++ 综合工具接入清单（接口映射表、内存预算调优、锁模型避坑指南、CMake `add_subdirectory` 嵌入方式） | `YCP-04` |

---

## 5. 详细验收标准（`YAC-01` ~ `YAC-05`）

| 验收项 | 客观通过标准 | 验证方法 |
| --- | --- | --- |
| **`YAC-01` 编译与零核心侵入** | 在 Linux（GCC 11+ / C++17）开启 `-Wall -Wextra -Wpedantic` 零警告编出 `ngb_provider.so`；无 SDK 通用构建独立通过；`npm test`、架构、文档门禁通过，`src/` 与 `native/` 对插件引用为 `0`。Windows 发布输入变化时再运行原生发布门禁 | `cmake --build` + `npm run test:brief` + `npm run test:architecture` |
| **`YAC-02` 协议与语义等价** | 7 个核心 RPC（`ngb-provider/1.0`）与 2 个快照扩展 RPC（`ngb-provider-snapshots/1.0`）全部通过 [`src/contracts/data_provider.js`](../../src/contracts/data_provider.js) 与 [`src/contracts/provider_snapshot_extension.js`](../../src/contracts/provider_snapshot_extension.js) 校验；对 [`edge_cases.v`](../../examples/yosys_adapter/edge_cases.v) 的 `$paramod`、匿名网、混合常量/切片、黑盒、转义标量网 `sig[3:0]` 和空连接，产出与第一档 Python Adapter 等价的 Netlist IR | `examples/yosys_adapter/cpp_plugin/tests/plugin_e2e.mjs`（与 Python 版输出做规范化 DTO 对照） |
| **`YAC-03` 并发、写锁与取消安全** | 后台持续发起 50 路并发 `getModuleGraph` + `traceSubgraph` 的同时，主线程连续执行 20 次 `ngb_provider_publish`：0 崩溃、0 数据竞争（支持 ASan/TSan 验证）、0 内存泄漏；写锁期间准确返回 `PROVIDER_BUSY`；已淘汰版本返回 `STALE_REVISION`；发送 `design.cancelRequest` 后在途大查询在 100ms 内终止并返回 `CANCELLED` | C++ 独立并发单测 + [`tests/plugin_e2e.mjs`](../../examples/yosys_adapter/cpp_plugin/tests/plugin_e2e.mjs)（含真实 HTTP 取消） |
| **`YAC-04` 零落盘与性能实验** | 插件运行目录不生成 `.v` / `.json` 临时导出文件。同机同 pass 的千级单元样本按 G7 分开测量捕获和查询。连续五轮各自要求查询 p50 降幅严格 >50%，且预热后和发布后 C++ 进程树 RSS 都严格低于同轮 Python | 同机（`mfs-remote` Yosys 0.53）同样本对照计时，结果归档于忽略目录 `dc_runs/phase4_yosys_cpp_plugin/` |
| **`YAC-05` 安全与脱敏门禁** | 仅绑定 `127.0.0.1`；缺/错 Bearer Token 全部返回 `HTTP 401`；`NGB_PROVIDER_TOKEN` 仅经环境变量读取，不出现在 `ps` 命令行、stdout、stderr 或浏览器 Process Log / JSONL 导出中；异常断连与 `PROVIDER_BUSY` 不破坏浏览器既有画布 | 安全注入测试 + 浏览器 Process Log JSONL 核对 |

---

## 6. 建议启动环境（已核实）

已核实 `mfs-remote`（`dell-Precision-7920-Tower`）可直接用于本计划全流程开发与验证：
- Yosys 路径：`/home/wzh/software/yosys_install/yosys`（**Yosys 0.53**）
- 构建配置：`/home/wzh/software/yosys_install/yosys-config`（已启用 `-std=c++17 -DYOSYS_ENABLE_PLUGINS -DYOSYS_ENABLE_TCL`）
- 基础工具链：`g++ 11.4`、`cmake`、`tclsh 8.6` 均已就绪。

## 7. 实施口径与节点提交规则（2026-12-11 细化）

本节细化并修正上文草案中冲突的路径及未经测量的承诺：

- C++ 文件采用项目要求的 PascalCase：`Json.hpp`、`SnapshotModel.hpp`、`SnapshotCatalog.hpp`、`Provider.*`、`SubgraphTracer.*`、`LoopbackHttpServer.*`、`YosysRtlilExtractor.*`、`YosysPluginEntry.cpp`。JSON 模型是宿主无关 DTO；仅两个宿主适配编译单元引用 Yosys SDK。
- 所有新增代码、独立 CMake、可选测试和压力脚本均在 `examples/yosys_adapter/cpp_plugin/`；可选 E2E 放 `cpp_plugin/tests/`，不加入默认 npm 测试发现或发布输入。设计/执行记录放现有 docs 目录。
- 不自动监听所有 Yosys pass；发布点由主线程显式命令控制。普通综合期间读者可读上次已发布快照。只有捕获/发布事务 busy 时拒绝新读取；已取得快照的查询安全完成。
- 原始 process 尚未降低时优先显式拒绝，提示先执行 `hierarchy; proc`，不修改设计、不生成伪造 pre-proc 快照。若以后增加 copy-only lowering，必须独立记录 derivation 并验证主设计不变。
- 本参考层先支持模块内追踪和显式层次/黑盒边界。跨层完整 ROI、Pin 穿墙由 NGB 已有工作台能力验收；不能把模块内追踪冒充跨层引擎。有序 through 必须真正实现或明确拒绝，不能静默忽略。
- 不提供 STA；时序返回绑定真实 revision 的空 overlay 和明确 no-STA 标识，不编造 slack。
- 每个节点完成后执行两轮代码检视：第一轮查契约/所有权/失败路径，修复并复测；第二轮查边界条件/并发/安全/回归，修复并复测。两轮结果及未解决项记录后才 stage 明确路径并 commit。用户已授权本地提交；不自动 push。
- 构建、CTest、默认 npm 门禁、可选真实 Yosys/浏览器、sanitizer 和性能实验在 `mfs-remote` 的独立目录运行；本地仅轻量编辑/检查。完整日志、二进制、临时 RTL 留远端 `dc_runs/`。Windows 原生打包只有发布输入变化时触发，本次以输入隔离检查和已有发布门禁证明为准。

## 8. 逐节点详细开发过程

| 节点 | 开发顺序和具体产物 | 失败与回滚 | 节点验收及两轮审查重点 |
| --- | --- | --- | --- |
| YCP-00 计划 | 核对契约/SDK/当前 Git；补齐本节；建立 execution-plan/work-log；记录远端目录 | 不覆盖用户未跟踪 QA 文档；不改运行时 | 两次检查范围和可执行性；文档链接检查；先提交计划 |
| YCP-01 通用层 | 先实现有界 JSON；再实现冻结快照/版本目录；补 RPC 参数与作用域校验、层次分页、DTO 投影、空 timing、有界 trace/cancel；最后接 HTTP/SSE、独立 core/http tests、无 Yosys 的 CMake 配置 | 快照超预算拒绝且旧版本保留；busy RAII；未知/非法请求固定脱敏错误；停止先取消再 join；日志 sink 失败不遮蔽原异常 | 无 SDK 编译；解析超限/UTF-8/重复键；保留句柄跨淘汰；并发读写；typed refs/方向/切片；401/HTTP framing/连接上限/SSE gap/重启停止 |
| YCP-02 宿主层 | 核对实际 SDK 路径和 ABI；逐模块提取 wires/ports/parameters/cells/pins/assigns；保留 scalar/vector/escaped/四态常量；注册四条命令；实际加载 `.so` | process/空设计/缺 token/端口绑定/超预算明确失败；失败发布不增 revision、不丢旧快照；start/stop 可重复 | edge_cases 在 hierarchy/proc 后输出合法 DTO；与 Python 同 pass 规范化对照；无 write_json/临时导出；status 不泄密；所有 SDK 引用留宿主层 |
| YCP-03 快照扩展 | listRevisions 保存每版真实 info/sourcePass；游标绑定目录代际和查询；mapping 使用 canonical 名/参数/连接/稳定网位证据，合并 N:M 重叠证据 | 版本丢失返回 STALE_REVISION；不按快照内数值 bit ID/数组次序匹配；不把结构对应当形式等价；不确定项留给保守 fallback | 两个扩展 RPC 过现有 codec；1:1/1:N/N:M/added/removed/replaced/rewired/restructured；Compare mapping 无非法引用/重复组；取消中断 |
| YCP-04 真实验收 | 可选 Node 脚本启动 Yosys Tcl 宿主，运行 read/hierarchy/proc/start/opt/publish/techmap/abc/publish；驱动现有代理和真实浏览器；运行并发/停止/取消/失效版本/诊断注入与 sanitizer | 限时失败保留日志；浏览器保留旧画布；原错误归属于原 request/revision；环境不支持的 sanitizer 明确记限制 | 现有 DTO codec→IR→默认 AnchorLayered→SVG；层次/Overview/跨层导航/Compare/旧 timing stale；实际 Log 详情和 JSONL 脱敏；50 查询+20 publish；默认 npm/架构/文档门禁 |
| YCP-05 迁移手册 | 写真实构建/运行/测试命令、模块依赖、内部 DesignDB 映射、锁/生命周期/字节预算、宿主嵌入方式、已测证据和未实现能力 | 不把内部仓尚未验证的工作写成已完成；保留首档参考入口 | 新目录无 SDK CTest 可独立使用；按 README 重跑 quickstart；文件/命令/错误矩阵与实现一致；两轮文档与代码核对后提交 |

## 9. 验收矩阵与证据格式

每项记录命令、exit code、环境/版本、日志路径、关键数值及状态（通过/失败/未运行/环境受限），不能把 skip 当通过。

| Gate | 必须验证的断言 | 证据 |
| --- | --- | --- |
| G1 纯通用层 | 无 Yosys 配置、C++17、Wall/Wextra/Wpedantic；独立 CTest 通过；所有运行时/发布代码零反向引用 | 配置/构建/CTest 日志，引用检查 |
| G2 协议和实体 | 七核心+订阅+两扩展过现有 JS codec；非法字段/ID/版本/scope 不被默许；空图和 unknown 方向合法；同 pass Python 对照保留语义 | 可选集成验收结果及 DTO 归一化差异摘要 |
| G3 生命周期 | 50 路读取与 20 次发布并行，两类查询在发布期间均须成功，容量拒绝须有明确 HTTP 503，其他连接异常失败。保留 32 连接限制及 busy/stale/cancel 语义，淘汰不影响在途句柄。真实取消从发送到完整响应 ≤100 ms，完整 Acquire p95 <10 µs | CTest、压力摘要；ASan/UBSan，TSan 支持时运行，不用 ASan 推断无数据竞争 |
| G4 传输与诊断 | 127.0.0.1 only、缺错 token 401；拒绝畸形 framing/超限；SSE 重连补发且 gap 显式；token 不进入 stdout/stderr/Log/JSONL；sink 故障保留原失败 | HTTP 测试、真实日志详情/JSONL、有界异常注入 |
| G5 真实综合与视图 | proc 后启动，opt/techmap/abc 真发布，前后 revision 可独立读。检查 IR、SVG、层次、Pin、跨层查询的黑盒边界、真实事件触发旧 timing 失效、断连保留 Compare 和 JSONL。无 STA 的插件不做数值验收 | 真实 Yosys/浏览器报告与截图/导出留远端 |
| G6 隔离和回归 | 默认 npm test、architecture、docs；未改变 src/native/package/vendor/release 输入；不新增默认依赖 | 门禁日志和 git diff 路径 |
| G7 性能实验 | 同机同 pass、同图、同保留数。原 1,024 单元样本填满双方 16 版，C++ 上限 1 GiB。每轮分别交错测量 20 次已发布图查询和 20 次重新发布，报告 p50/p95、RSS 和载荷。逐轮要求 C++ 查询 p50 < Python 的一半，且预热后、发布后两次 C++ 进程树总 RSS 均 < Python 加常驻 Yosys 进程树总 RSS | `tests/benchmark_repetitions.mjs` 连续五轮全部通过。原始计时、两次逐 PID 读数、汇总和输入指纹留在 dc_runs。缺证、持平、任一轮失败均不通过，禁止平均、筛样或替换失败轮次 |

版本目录按每版完整逻辑数据计费，同一只读数组跨版本共享也不抵扣预算。按 revision FIFO 淘汰，单快照超额时保留已发布版本。宿主 DB、在途 shared_ptr 和 JSON/HTTP 缓冲另计峰值。G7 度量两个固定时点的进程树 RSS 总和，共享页可能重复计入。峰值需单独测量。

### 追加内存优化节点（2026-12-12）

1. 在发布阶段完成最终 DTO 校验，再比较相邻两版同一模块、同名数组的完整内容。读锁内只固定前版句柄和提交新版本。验证变化字段、顺序、历史读、修改副本、失败原子性、淘汰释放及取消。保留 G1–G6 的时限和资源上限。
2. 在五轮验收器内用原始进程树重算两个 RSS 采样点，验证父子关系和两次采样的宿主身份。用优化前的真实报告及缺样、等值、子进程丢失等反例验证拒绝路径。对冻结二进制跑两批完整 G7，独立复算样本和指纹。
3. 复核真实浏览器黑盒路径、诊断和导出，按第 7 节完成两轮检视、修复和复测。证据与适用范围见[执行记录](../progress/yosys_cpp_plugin_execution_2026_12.md#快照共享与内存验收)。

## 10. 执行记录入口

- 总执行队列：[execution-plan.md](execution-plan.md)。
- 工作日志：[work-log.md](../progress/work-log.md)。
- 本次远端隔离目录：`/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_plugin_20261211`。
- 实测环境：Yosys 0.53（53c22ab7）、GCC 11.4、Node 24.16；登录 shell PATH 未包含 Yosys，命令需显式配置 `YOSYS_CONFIG` / `NGB_YOSYS_BINARY`。
- 2026-12-11 开始时远端 load average 117.76/107.88/100.73；性能数据必须附当前负载，无法达到原始产品门禁时保留失败并定位，不擅自放宽阈值。

## 11. 首轮签收历史与后续内部仓参考

详细证据、节点提交和两轮检视修复见[独立执行记录](../progress/yosys_cpp_plugin_execution_2026_12.md)，内部团队从[cpp_plugin/README.md](../../examples/yosys_adapter/cpp_plugin/README.md)开始。

以下保留首轮签收事实；追加要求的连续五轮严格性能门禁和 Overview 原时限收口见[后续计划](yosys_cpp_performance_followup_2026_12.md)与[执行记录](../progress/yosys_cpp_performance_followup_2026_12.md)，不以历史例外代替当前状态。

2026-12-12追加收口已完成：最终C++6fe90843原公平五轮每轮严格>50%（最小50.243733%，裕量较小），Overview原50ms/完整单测及两轮282项三阶段矩阵通过；验收观测修复613275d7通过32项focused与两轮真实浏览器。详细源码冻结点、两轮审查/提交及所有历史失败见上述执行记录，不能把并行frontend工作混为同一验收版本。

- YCP-00–05 按节点完成计划、实现、两轮检视修复、复验和本地提交。G1–G5 的实际样本功能通过：无 SDK 核心、Yosys 0.53 插件、全部 RPC codec、同阶段 Python DTO 对照、50 路持续混合查询/20 次发布、SSE/busy/stale/cancel、安全诊断、真实 Pin 导航与 SVG/Canvas Snapshot Compare、Log/JSONL。不是对任意设计的无条件保证。
- Release、ASan/UBSan、TSan 各 3/3 CTest；取消先测得 292ms 未达标，修复后 Release 样本为 0ms（毫秒粒度）。sanitizer harness 独立 120s，普通 CTest 30s；原产品性能阈值不变。
- G6 部分例外：完整 npm 3536 pass/1 fail/1 skip，唯一未改的 Overview 50ms 断言在远端测得 111.65ms。原失败保留，轻量 Windows 同文件 10/10 通过；架构/文档通过。核心/发布输入无改动，没有伪称完整 npm 全绿。
- G7 已完成公平实验，50% 目标未稳定达到：两轮查询 p50 改善 50.72%/48.24%；最后一轮 C++/Python 为 123.28/238.19ms，发布为 127.55/474.28ms。C++ 完整 JSON DTO 快照保留占用更多 RSS，不能把延迟优势当成内存优势。
- 内部移植的两处主要替换边界覆盖同等网表/历史子集。真实 STA 需要单独接入 timing 实现、上下文与能力；有序 through、精确 pin/bit-state 和真正内部跨层 trace 尚未实现，返回明确拒绝/不透明边界，不冒充已支持。Yosys 归一化后无法区分的原始 `[0:0]` 语法不凭空恢复。
- 本轮不接触内部私有 DB，不承诺固定 80% 复用比例，不推送远端。后续优先项是内部真实 DTO/锁/STA 适配与内存表示压缩，再按相同公平样本复测延迟。
