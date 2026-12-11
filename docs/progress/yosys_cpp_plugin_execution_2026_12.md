# Yosys C++ 进程内插件执行与验收记录

执行日期：2026-12-11–12。范围与门禁见[执行计划](../plans/yosys_cpp_inprocess_plugin_plan_2026_12.md)，内部仓入口为[迁移手册](../../examples/yosys_adapter/cpp_plugin/README.md)。此记录不代表内部私有工具已接入。

本文保留首轮实现和原始失败证据；追加的性能稳定性优化与 Overview 原时限验收见[两项例外收口记录](yosys_cpp_performance_followup_2026_12.md)。

## 环境与复现

- 远端根目录：`/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_plugin_20261211`。以下日志路径均相对此目录；所有编译、Yosys、sanitizer、完整单测和浏览器产物留在该目录。
- Yosys 0.53（53c22ab7）、GCC 11.4、Node 24.16；`YOSYS_CONFIG=/home/wzh/software/yosys_install/yosys-config`，`YOSYS_INCLUDE_DIR=/home/wzh/software/yosys_install`。该安装的 config 指向旧 include 路径，故显式指定 SDK。
- `dc_runs/release_build` 为 Release 插件/CTest；`asan_build`、`tsan_build` 为无 Yosys SDK 的独立测试构建。Playwright 使用既有环境，Chrome 为 `/usr/bin/google-chrome`。
- 远端 load average 多次超过 100。性能不是隔离空载测量；记录原始样本，不作跨机器保证。

## 节点与两轮检视

| 节点 | 交付与检视修复 | 提交 |
| --- | --- | --- |
| YCP-00 | 细化步骤/验收/失败矩阵，统一命名、FIFO、能力和测量口径；两轮文档检视 | `e62d7676` |
| YCP-01 | JSON/RPC、版本目录、module-local trace、HTTP/SSE、独立测试；修复异常安全、停止登记、Unicode、HTTP framing/预算、排列确定性 | `16687696` |
| YCP-02 | 直接 RTLIL 提取和四条命令；修复 SDK/ABI、索引前预检、长名逐位复制、日志 flush/脱敏与发布后通知分类 | `7ca853e5` |
| YCP-03 | 显式注入快照扩展、真实目录和结构 N:M 映射；修复指纹/歧义/合并复杂度、响应展开、受检复制、取消竞态；完成两轮独立审查及增量复核 | `e4c88ee1` |
| YCP-04 | 持续混合并发、实际浏览器、生命周期与同样本性能；脚本两轮审查修正作用域同步、微小 pin 点击、Canvas 验收、退出与统计口径；功能签收，性能阈值例外见下表 | `25917014` |
| YCP-05 | 内部 DB 映射、生命周期、预算、错误矩阵、构建嵌入、真实 STA 额外接入要求；两轮文档/代码一致性检视；实测及例外落盘 | 随迁移手册节点提交 |

## 功能、安全与诊断

| 门禁 | 实测结果与边界 | 证据 |
| --- | --- | --- |
| 无 SDK/Release 编译 | README 全新无 SDK Debug 配置的两个 SDK 变量均空，零警告、3/3（7.00s）；最终 Release 零警告，3/3（2.23s）；退出码表平凡析构常量后复验 3/3（2.78s） | `dc_runs/ycp05-quickstart-*.log`、`ycp03-release-*-final.log`、`ycp04-shutdown-*.log`（均在 dc_runs） |
| 内存/数据竞争检查 | ASan/UBSan 3/3，17.75s；TSan 3/3，53.04s。TSan 初版 30s harness 超时保留，sanitizer 单独设 120s，普通测试仍 30s | `dc_runs/ycp03-{asan,tsan}-ctest-final.log` |
| 真实综合/契约 | 同阶段 Python 全 DTO 对照、4 模块、七 RPC+订阅+两扩展 codec、IR/默认 native-layered/SVG/Compare；真实 proc/opt/techmap/abc，25 revision | `dc_runs/ycp03-integration-final.log`、`dc_runs/phase4_yosys_cpp_plugin/run-8fVUrS/acceptance.json` |
| 并发/恢复 | 50 路持续交替 graph/trace 与 20 次发布；busy、失效版本、旧句柄、重复 stop/start；32 连接与 503 有界拒绝、SSE 补发/过期、listener 故障注入 | 同上与 CoreTests/HttpTests |
| 取消 | 旧实测 292ms 未达目标，修复受检复制、隐藏深拷贝和登记清理竞态后，最终复制取消/在途取消均 0ms（毫秒粒度）；不宣称硬实时 | `dc_runs/ycp03-cancel.log`、`ycp03-cancel-final.log` |
| 长名/宽总线 | 65530 字符名称 × 65536 位，512 MiB 子进程地址空间限制下通过；peak RSS 35388 KiB，579ms；输入 memfd，无导出 | `dc_runs/ycp02-long-signal.log` |
| 鉴权/日志 | 仅 127.0.0.1，缺/错凭证 401，非法 framing/超限拒绝；原异常通过 exception_ptr 注入，有界日志/sink 故障不遮蔽结果；token 作为 requestId 注入也不泄漏 | HTTP/CoreTests、真实集成 host.log |
| 默认产品门禁 | 最终架构 552 modules/1524 edges，零跨层/环/未解析；提交后文档 1503 links/0 missing，另含 example README 的23条本地链接手工核对通过。完整 npm 3536 pass/1 fail/1 skip；唯一未改的 Overview 50ms 断言为 111.65ms | `dc_runs/ycp05-architecture-final.log`、`npm-unit.log`、`ycp05-docs-final.log` |
| 原门禁例外 | Overview 远端单独复验仍未过；轻量 Windows 单文件直跑 10/10 通过。未调整 fixture/阈值，也未用其替代或改写完整套件失败 | `dc_runs/overview-recheck.log`；本地执行记录见 work-log |
| 隔离 | `src/native/tools/vendor/package.json` 无本次改动或插件反向引用，默认 npm/离线包不依赖插件。Windows 发布输入未改，不重复构建整包 | Git diff 路径/引用检查 |

真实浏览器最终退出 0，证据为 `dc_runs/phase4_yosys_cpp_plugin/run-EvOOQ3/` 与 `dc_runs/ycp04-browser-final.log`：

- Provider 同源代理、层次按需展开与参数特化模块加载、Hierarchy Overview、`u_left/a → WIDTH=4 子模块 port a → 父 pin` 双向导航通过。脚本先经产品 viewport zoom 放大极小 pin 再点击，保留实际 target/terminalId 证据；不修改运行时或绕过导航。
- Snapshots rev 1/5 的 Provider Mapping Compare 经真实 UI 在 SVG/Canvas 完成，Canvas 两侧实际可见节点数 29/94。Canvas 使用 host 的绘制计数验收，不能用 SVG DOM 节点数冒充 Canvas 绘制。
- 真 owner hold 产生 `PROVIDER_BUSY`，真发布至 rev 35 淘汰 rev 1 后得到 `STALE_REVISION`；旧 Compare 节点/相机保留。
- 实际展开 Process Log 详情、下载并解析 JSONL 38 rows；原 stack/request/revision 存在，busy/stale 为 warning，无凭证/配对片段，零源文件请求。截图和 `browser/process-log.jsonl` 保留远端；主 agent 实际查看了最终 Canvas 截图。
- 退出审查额外将函数 static 错误码 map 改为平凡析构常量数组，避免 global runtime join worker 时读到已析构容器；8 项码表语义不变，独立复核并重编 CTest 3/3。

## 公平性能实验

两轮均为 1024 个真实 XOR 单元；双方先到同一 live hierarchy/proc 阶段、预填 16 版目录，查询同版缓存图，规范化全 DTO deepEqual；3 次预热、20 次交错采样，nearest-rank p50/p95。发布计时为相同 owner hierarchy pass + 捕获/发布/FIFO，不把 Python 的 JSON 导出算入查询。RSS 包含 Python 的常驻 Yosys 子进程，按进程树当前 RSS 求和（可能重复计共享页，不是 peak）。

| 轮次 | C++ 查询 p50/p95 ms | Python 查询 p50/p95 ms | 查询 p50 降幅 | C++ / Python 发布 p50 ms |
| --- | --- | --- | --- | --- |
| `benchmark-jgV210` | 152.04 / 189.30 | 308.50 / 510.31 | 50.72% | 137.17 / 501.15 |
| 最终复测 `benchmark-68KBCl` | 123.28 / 151.77 | 238.19 / 328.83 | 48.24% | 127.55 / 474.28 |

两轮原始数据均在 `dc_runs/phase4_yosys_cpp_plugin/<轮次>/benchmark.json`，清理 code=0/signal=null，无强杀。50% 目标首轮达到、复测未达，**不能认定稳定达到 ≥50%**。C++ 首轮发布后 RSS 为 298112 KiB，对照 Python+Yosys 为 131428 KiB；保留完整通用 JSON DTO 带来内存取舍，不宣称 C++ 内存更优。C++ 为实验明确配置 1 GiB 目录预算，双方保留数均为 16，Python 无对应字节上限。

## 内部仓签收边界

可复用协议/传输/不可变快照/查询/映射骨架；提取器和宿主入口替换可交付同等网表/历史子集。真正 STA 还需替换固定 no-STA timing 实现、run/context 元数据及能力声明。当前不提供有序 through、精确 pin/bit-state 或真正跨层内部 trace；不能把 GUI Pin 导航与后端跨层追踪混为同一能力。完整的 DB 锁、STA 任务、ECO、退出 hook 与性能/RSS 签收属于内部宿主。
