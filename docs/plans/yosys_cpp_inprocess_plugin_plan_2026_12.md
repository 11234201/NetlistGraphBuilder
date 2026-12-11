# Yosys C++ 进程内 Plugin 参考实现执行计划（`WP-16b` 第二档）

> 所属总计划：[eda_platform_hierarchy_and_canvas_plan_2026_12.md](./eda_platform_hierarchy_and_canvas_plan_2026_12.md) · 开发路线：[eda_platform_development_roadmap_and_methods_2026_12.md](./eda_platform_development_roadmap_and_methods_2026_12.md) · 协议契约：[Provider v1](../design/live_data_provider_contract_v1.md) · [Snapshot 扩展 v1](../design/provider_snapshot_extension_v1.md)
>
> 创建日期：2026-12-11 · 状态：规划待实施（开源参考模板，零核心依赖）

---

## 1. 背景、定位与复用价值

目前 `WP-16b` 第一档已在 [`examples/yosys_adapter/`](../../examples/yosys_adapter/README.md) 交付了纯 Python 外部进程版（通过 `write_json /dev/stdout` 管道驱动常驻 Yosys 进程），完成了协议与真实综合数据的端到端验证。

本计划用于交付 **`WP-16b` 第二档：Yosys C++ 进程内动态插件（`yosys -m ngb_provider.so`）**。其核心目标不是替代第一档，而是为**公司内部自研 C++ 综合 / STA 工具接入 NGB** 提供一份 **1:1 同构、可直接照抄骨架的开源 C++ 进程内参考实现**：

1. **真实进程内零落盘直读**：直接遍历 C++ 内存对象 `RTLIL::Design*` / `RTLIL::Module*` / `RTLIL::Cell*` / `RTLIL::Wire*` / `RTLIL::SigSpec`，不写任何临时 `.v` 或 JSON 文件。
2. **真实多线程锁与不可变快照模型**：验证综合主线程写 DB 与后台只读 HTTP/JSON-RPC 线程并发读取、写锁竞争返回 `PROVIDER_BUSY`、版本淘汰返回 `STALE_REVISION` 以及 `std::atomic<bool>` 协作取消。
3. **宿主无关骨架与 DB 适配层严格分离**：将协议、HTTP 回环服务、SSE、不可变快照目录和内存子图追踪封装为 **零 Yosys 依赖的纯 C++17 通用层**；公司内部私有仓库迁移时，**80% 代码可直接平移，只需替换 1 个 `DesignDB` 提取器文件与 1 个命令入口文件**。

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
2. **锁内只做句柄交换，锁外做计算与序列化**：`SnapshotCatalog::Acquire(rev)` 加锁时间 < 10 微秒，释放锁后再执行耗时图遍历与 JSON 编码，彻底杜绝拖慢综合主线程。
3. **有界内存与版本淘汰**：`SnapshotCatalog` 支持配置最大保留版本数（默认 `maxSnapshots = 8`）与字节预算；淘汰旧版本时仅从 `std::map` 移除引用，已在途查询持有的 `shared_ptr` 仍安全有效，后续再请求已淘汰版本返回 `STALE_REVISION`。
4. **协作式取消**：`POST /rpc` 为每个请求生成 `RequestCancelToken`（`std::shared_ptr<std::atomic<bool>>`）登记到活跃请求表；收到 `design.cancelRequest` 时立即置 `true`，`SubgraphTracer` 每扩展 64 个状态检查一次并立即抛出 `CANCELLED`。

---

## 3. 目录与模块划分（明确标注开源复用层 vs 宿主替换层）

计划新建目录 `examples/yosys_adapter/cpp_plugin/`，共 8 个模块：

| 文件 | 归属层级 | 职责说明 | 内部 C++ 仓迁移策略 |
| --- | --- | --- | --- |
| `snapshot_model.hpp` | **通用宿主无关层** | 不可变 `Snapshot` / `ModuleSnapshot` / `CellSnapshot` / `NetSnapshot` / `PinConnection` / `SignalSpan` / `RevisionMapping` 结构定义 | **直接复用** |
| `snapshot_catalog.hpp` | **通用宿主无关层** | 线程安全 `SnapshotCatalog`（版本递增、LRU 淘汰、`STALE_REVISION`、`write_busy` → `PROVIDER_BUSY` 状态管理） | **直接复用** |
| `json_rpc_codec.hpp` | **通用宿主无关层** | 零外部依赖有界 JSON 解析/序列化器与 `ngb-provider/1.0`（7 方法）+ `ngb-provider-snapshots/1.0`（2 方法）协议分发 | **直接复用** |
| `loopback_http_server.hpp/.cpp` | **通用宿主无关层** | 仅监听 `127.0.0.1:0`、常量时间 Bearer Token 校验、连接上限 32、请求头 16 KiB / 响应体 32 MiB 上限、`GET /events` SSE + 环形缓冲、`poll()` 可取消循环 | **直接复用** |
| `subgraph_tracer.hpp/.cpp` | **通用宿主无关层** | 针对不可变 `Snapshot` 的 C++ 内存有界 BFS 逻辑锥、`through` 有序检查点路径追踪与 `cancel_token` 检查 | **直接复用** |
| `yosys_rtlil_extractor.hpp/.cpp` | **Yosys 宿主适配层** | 唯一包含 `kernel/yosys.h` 的提取器：遍历 `RTLIL::Design*`、`SigSpec` chunks、`$paramod`、匿名网、黑盒、空引脚连接，并生成优化前后 `RevisionMapping` | **替换为内部 `DesignDB` 提取器** |
| `yosys_plugin_entry.cpp` | **Yosys 宿主适配层** | 注册 4 条 Yosys 命令：`ngb_provider_start`、`ngb_provider_publish`、`ngb_provider_status`、`ngb_provider_stop` | **替换为内部 Shell 命令入口** |
| `CMakeLists.txt` & `README.md` | **构建与迁移文档** | 独立 CMake 构建脚本（支持 `-DYOSYS_CONFIG=...`）与编译/运行/内部迁移对照指南 | 内部仓按自身构建系统接入 |

---

## 4. 分阶段实施路线（`YCP-01` ~ `YCP-05`）

| 阶段 | 任务名称 | 核心产出 | 依赖 |
| --- | --- | --- | --- |
| **`YCP-01`** | 纯 C++17 通用 Provider 骨架与独立单测 | 完成 `snapshot_model.hpp`、`snapshot_catalog.hpp`、`json_rpc_codec.hpp`、`loopback_http_server.*`、`subgraph_tracer.*`；编写无需 Yosys 即可运行的 C++ 单元测试（覆盖并发 `Acquire`/`Publish`、`STALE_REVISION`、`PROVIDER_BUSY`、`CANCELLED`、鉴权 401、SSE `Last-Event-ID` 补发） | 无 |
| **`YCP-02`** | Yosys `RTLIL::Design*` 内存提取器与插件入口 | 完成 `yosys_rtlil_extractor.*`、`yosys_plugin_entry.cpp` 与 `CMakeLists.txt`；在 `mfs-remote`（Yosys 0.53）编译产出 `ngb_provider.so` 并验证 `yosys -m ngb_provider.so` 加载与 4 条命令闭环；处理 `process` 存在时的 `design -push-copy` 安全降级或显式诊断 | `YCP-01` |
| **`YCP-03`** | 快照映射扩展与优化前后 Compare 打通 | 实现 `design.listRevisions` 与 `design.getRevisionMapping`（基于 Yosys 保留线网/单元名与结构指纹输出 `added/removed/replaced/rewired/restructured`），完整支持 `ngb-provider-snapshots/1.0` | `YCP-02` |
| **`YCP-04`** | 真实综合全链路验收与并发压力测试 | 新增可选脚本 `tests/e2e/yosys_cpp_plugin_e2e.mjs`：用 `yosys -m ngb_provider.so` 对 [`edge_cases.v`](../../examples/yosys_adapter/edge_cases.v) 依次执行 `read_verilog → hierarchy → proc → ngb_provider_publish → opt → ngb_provider_publish → techmap → abc → ngb_provider_publish`，驱动 NGB `--provider` 浏览器完成层次懒加载、Overview、Pin 穿墙、跨层路径、时序新鲜度、`Snapshots` 前后对比及高并发/ASan 压测 | `YCP-03` |
| **`YCP-05`** | 内部 C++ 团队迁移手册收口 | 在 `examples/yosys_adapter/cpp_plugin/README.md` 补充内部 C++ 综合工具接入清单（接口映射表、内存预算调优、锁模型避坑指南、CMake `add_subdirectory` 嵌入方式） | `YCP-04` |

---

## 5. 详细验收标准（`YAC-01` ~ `YAC-05`）

| 验收项 | 客观通过标准 | 验证方法 |
| --- | --- | --- |
| **`YAC-01` 编译与零核心侵入** | 在 Linux（GCC 11+ / C++17）开启 `-Wall -Wextra -Wpedantic` 零警告编出 `ngb_provider.so`；`npm test`、`npm run test:architecture`、`npm run test:docs` 与 `npm run release:windows` 在未安装 Yosys 环境下 100% 通过，`src/` 与 `native/` 对 `examples/yosys_adapter/cpp_plugin/` 引用数为 `0` | `cmake --build` + `npm run test:brief` + `npm run test:architecture` |
| **`YAC-02` 协议与语义等价** | 7 个核心 RPC（`ngb-provider/1.0`）与 2 个快照扩展 RPC（`ngb-provider-snapshots/1.0`）全部通过 [`src/contracts/data_provider.js`](../../src/contracts/data_provider.js) 与 [`src/contracts/provider_snapshot_extension.js`](../../src/contracts/provider_snapshot_extension.js) 校验；对 [`edge_cases.v`](../../examples/yosys_adapter/edge_cases.v) 的 `$paramod`、匿名网、混合常量/切片、黑盒、转义标量网 `sig[3:0]` 和空连接，产出与第一档 Python Adapter 等价的 Netlist IR | `tests/e2e/yosys_cpp_plugin_e2e.mjs`（与 Python 版输出做规范化 DTO 对照） |
| **`YAC-03` 并发、写锁与取消安全** | 后台持续发起 50 路并发 `getModuleGraph` + `traceSubgraph` 的同时，主线程连续执行 20 次 `ngb_provider_publish`：0 崩溃、0 数据竞争（支持 ASan/TSan 验证）、0 内存泄漏；写锁期间准确返回 `PROVIDER_BUSY`；已淘汰版本返回 `STALE_REVISION`；发送 `design.cancelRequest` 后在途大查询在 100ms 内终止并返回 `CANCELLED` | C++ 独立并发单测 + `yosys_cpp_plugin_e2e.mjs` |
| **`YAC-04` 零落盘与性能优势** | 整个运行期工作目录零 `.v` / `.json` 临时导出文件产生；相比第一档 `write_json` 管道版，千级单元模块 `design.getModuleGraph` 端到端延迟降低 ≥ 50% | 同机（`mfs-remote` Yosys 0.53）同样本对照计时，结果归档于忽略目录 `dc_runs/phase4_yosys_cpp_plugin/` |
| **`YAC-05` 安全与脱敏门禁** | 仅绑定 `127.0.0.1`；缺/错 Bearer Token 全部返回 `HTTP 401`；`NGB_PROVIDER_TOKEN` 仅经环境变量读取，不出现在 `ps` 命令行、stdout、stderr 或浏览器 Process Log / JSONL 导出中；异常断连与 `PROVIDER_BUSY` 不破坏浏览器既有画布 | 安全注入测试 + 浏览器 Process Log JSONL 核对 |

---

## 6. 建议启动环境（已核实）

已核实 `mfs-remote`（`dell-Precision-7920-Tower`）可直接用于本计划全流程开发与验证：
- Yosys 路径：`/home/wzh/software/yosys_install/yosys`（**Yosys 0.53**）
- 构建配置：`/home/wzh/software/yosys_install/yosys-config`（已启用 `-std=c++17 -DYOSYS_ENABLE_PLUGINS -DYOSYS_ENABLE_TCL`）
- 基础工具链：`g++ 11.4`、`cmake`、`tclsh 8.6` 均已就绪。
