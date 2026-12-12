# Yosys C++ 进程内插件执行与验收记录

执行日期：2026-12-11–12。范围与门禁见[执行计划](../plans/yosys_cpp_inprocess_plugin_plan_2026_12.md)，内部仓入口为[迁移手册](../../examples/yosys_adapter/cpp_plugin/README.md)。此记录不代表内部私有工具已接入。

本文保留首轮实现和原始失败证据；追加的性能稳定性优化与 Overview 原时限验收见[两项例外收口记录](yosys_cpp_performance_followup_2026_12.md)。

## 快照共享与内存验收

2026-12-12 在 `5ce3daba` 上冻结产品与 Python 对照。最终插件的两批连续五轮均满足 G7。预热后 C++ 进程树 RSS 比同轮 Python 低 **50.22%–55.51%**，发布后低 **50.90%–55.09%**。完整 HTTP 查询 p50 降幅为 **64.86%–69.46%**。两个采样点均为当时进程树的 RSS 求和，Python 含常驻 Yosys，共享页可能重复计入。该结论只适用于本次 1,024 单元、16 个保留版本的固定实验。若相邻版本的大数组都不同，共享机会会减少。内部仓需用自己的真实 pass 序列另测峰值与延迟。

### 两轮检视、修复和复验

| 节点 | 第一轮 | 第二轮 |
| --- | --- | --- |
| 不可变快照 `1b7bf0b1` | `Json` 仅在发布校验后冻结模块的非空顶层数组。按上一版同模块同字段逐值比较，键、顺序、嵌套标志与正负零均参与。修复非 const 访问的副本隔离和跨表示相等性。确认 16 版共享数组，元数据仍独立，淘汰能释放旧快照 | 直接对快照副本调用右值 Trace 时，读端的可写访问会触发无取消检查的复制。改为只读访问端口和连接，可写网络用受检复制。保留原普通复制的 100 ms 测试并增加冻结副本。大容量同内容字符串验证按实际所有者的容量逐版计费，超额时保留原错误位置且不消耗版本 |
| 逐轮判据 `95bdbfff` | 验证两次进程树的 PID、父子关系、真实解释器与宿主、稳定身份和总和。原版真实报告的查询达标，两个 RSS 时点均被正确拒绝 | 修复稀疏数组可能跳过缺失样本的问题。补充等值、漏掉常驻 Yosys、进程混用、退出异常和非均匀样本第 10/19 项的反例。两轮纯校验测试各 10/10，再独立复算正式批次 |
| 浏览器 `e43af35e` | `live1.log` 在 `run-pkRQTd` 中捕获过时的路径错误码断言。使用产品的正式跨层不可用提示，验证无层级页、起止层级为破折号、真实连线和黑盒边界。检查 `show-path.partial`，避免把黑盒误报为预算耗尽 | 补查端点未截断、未知距离计数为零。核实原始日志与 JSONL 对应记录一致，保留预算警告、断连、凭证脱敏和画布断言。两次真实浏览器通过 |

共享只发生在相邻版本的相同内容之间。新数组有独立的只读所有者，不持有整份前版，没有全局缓存。统计保留字节时不减免相同数组的费用，并计入其管理开销。极接近字节上限时可能提前淘汰。目录默认 8 版、256 MiB 和原 FIFO 规则不变。G7 使用原基准的 16 版、1 GiB 配置。

用 `nm -D --defined-only` 对照旧版与最终插件，名称中含 `Yosys` 的 314 个已定义符号相同。动态定义符号总数由 538 变为 559，差异均涉及 `ngb`，包括 `Json` 的存储表示。此检查不保证二进制兼容。移植时统一重编 C++ 各层。

### 同机实验与逐轮复算

远端根目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_memory_5ce3daba/dc_runs/`。Linux x86_64，Yosys 0.53，GCC 11.4，Node v24.16.0，Python 3.10.12。下文的日志名均相对该目录，原始报告目录在其 `phase4_yosys_cpp_plugin/` 下。每个任务同名的 `.sh`、`.log` 和 `.exit` 分别保留命令、输出及退出码。参见[执行命令](../../examples/yosys_adapter/cpp_plugin/README.md)。

- `baseline.log` 中 `benchmark-i9zKNv` 用原插件单轮测得预热后 284,016 / 136,520 KiB，发布后 300,324 / 131,056 KiB，顺序为 C++ / Python。原插件 SHA-256 为 `179db0b480cad1b8b32dfaeda5961fb76c7bcab53dde647a8cd74b14f70eb1ff`。开发版 `benchmark-NyhgWk` 与 `repetitions-UgFAMA` 仅供排查，不计入下表。
- 最终插件 `final/ngb_provider.so` 的 SHA-256 为 `7a9940a6a07eeaffea1653478695206b9dc4b496646550d66a2f3394ad88cfc1`。原 `tests/benchmark.mjs` 未改，SHA-256 为 `2eac4bf33d386147b99e71ab2b8dea4dd332d7ced213c22f30887c0c78df600f`。未改 Python、数据、采样顺序、保留数、运行优先级或 CPU 亲和性。
- `five2.log` 和 `five3.log` 分别对应 `repetitions-FXrFdT/acceptance.json` 和 `repetitions-82xKtt/acceptance.json`，均退出 0。逐一校验原报告、输入、插件及五份 Python 源码的 SHA，复算进程树、所有原始计时的 nearest-rank p50/p95 和未舍入的查询降幅。每版规范图为 3,150,665 字节，两侧响应为 3,150,711 / 3,150,864 字节。查询与重新发布各保留 20 次交错样本，每轮均严格满足两项 RSS 对照和查询降幅 >50%。无替换轮次。

RSS 列是 C++ / Python 的 KiB，计时列是 p50 / p95 的 ms。降幅按 `1 − C++ 查询 p50 / Python 查询 p50` 计算。

| 批次与轮次 | 预热后 RSS | 发布后 RSS | C++ 查询 | Python 查询 | 查询降幅 | C++ 发布 | Python 发布 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| FXrFdT · 1 | 64020 / 137636 | 62476 / 135952 | 120.99 / 161.43 | 392.10 / 657.04 | 69.1427% | 321.99 / 344.61 | 810.50 / 1076.13 |
| FXrFdT · 2 | 63700 / 135372 | 65784 / 135244 | 115.21 / 150.83 | 353.92 / 626.39 | 67.4472% | 273.71 / 312.00 | 735.23 / 1056.70 |
| FXrFdT · 3 | 63540 / 132356 | 64324 / 131008 | 129.71 / 169.40 | 369.17 / 675.64 | 64.8639% | 314.07 / 359.63 | 827.84 / 984.63 |
| FXrFdT · 4 | 63012 / 138756 | 61116 / 135476 | 117.29 / 147.02 | 362.01 / 679.80 | 67.6001% | 270.89 / 320.79 | 758.76 / 1109.55 |
| FXrFdT · 5 | 62800 / 134092 | 61112 / 129236 | 113.59 / 151.79 | 357.74 / 613.53 | 68.2490% | 263.50 / 311.32 | 786.86 / 1120.64 |
| 82xKtt · 1 | 66560 / 133720 | 64996 / 133968 | 114.92 / 145.81 | 372.09 / 699.47 | 69.1147% | 256.83 / 308.75 | 730.08 / 1009.42 |
| 82xKtt · 2 | 63784 / 137804 | 62864 / 134208 | 114.81 / 159.57 | 359.64 / 639.60 | 68.0762% | 273.94 / 314.57 | 696.14 / 930.72 |
| 82xKtt · 3 | 63544 / 135592 | 63228 / 134820 | 132.77 / 164.92 | 386.96 / 726.74 | 65.6888% | 307.91 / 325.02 | 809.94 / 1000.46 |
| 82xKtt · 4 | 62452 / 137644 | 60996 / 135828 | 119.07 / 167.82 | 389.61 / 686.94 | 69.4378% | 270.09 / 328.34 | 729.10 / 1146.41 |
| 82xKtt · 5 | 60476 / 135920 | 60772 / 132828 | 120.25 / 161.20 | 393.75 / 715.71 | 69.4602% | 306.62 / 358.67 | 689.22 / 962.35 |

### 其余门禁与复验环境

- CTest 的 Release、无 SDK Debug、ASan/UBSan 和 TSan 在 `release3.log`、`core3.log`、`asan2.log`、`tsan2.log` 中各 6/6。以同一组最终文件在 `recheck.log` 再跑一遍，四种配置仍各 6/6。未见编译警告或 sanitizer 报错。普通测试 30 s、sanitizer 120 s，100,000 次完整 Acquire 的 p95 最大 6.808 µs，低于 10 µs。普通与冻结副本、trace、编码和层次查询的取消均通过 100 ms 门槛。
- `live2.log` 和 `live3.log` 均退出 0。各 45/45 个插件脚本测试，7/7 组同阶段 Python 对照和 512 MiB 下的连接、别名、长信号检查通过。真实宿主和浏览器见 `run-6jiBZd` 与 `run-GPJqZg`。50 路读取与 20 次发布重叠时，发布中 graph / trace 分别成功 191 / 191 和 194 / 194 次。明确 HTTP 503 分别 183、158 次。真实 HTTP 取消分别用时 1.146702、1.291768 ms。每次 JSONL 均为 48 行，宿主退出 0，无强制停止或临时网表。
- `appchecks.log` 中架构检查 600 个模块、1,692 条依赖，未解析、越界和环均为零。图基准 1,024 / 4,096 / 8,192 个单元均完成布线、零违规。产品、默认测试发现和 Windows 发布输入未改。
- `matrix1.log` 记录服务器全核繁忙时严格 mapped 的 7 个原始超时，阶段矩阵没有启动。按原命令在 Windows 隔离副本复验，逐文件校验资产，确认清单只有路径迁移。严格 mapped 47/47，三阶段 141 份网表的 Bus / Bits 共 282/282，每阶段 94 项。最慢 `dp_020/mapped/bus` 为 15,044 ms，原限时 45,000 ms、全图、零硬违规和禁止回退均保持。重新用发布校验器验过矩阵，报告 SHA-256 为 `438778937d54c3b51bd38633cdfaa65461b8ecfabaccc9a660bc5275225420ad`。
- `product1.log` 的完整测试与 `product2.log` 的单文件测试各出现一次 Overview 三次访问投影超时，分别为 53.40、95.55 ms。Windows 同一提交的 Overview 专项 19/19，完整测试 3,793 通过、0 失败、17 跳过。Windows Node v24.12.0，日志、清单及矩阵报告归档在远端 `windows-gate/`，本机临时副本已清理。保留原 50 ms 断言。
- 远端 `product3.sh` 等本批基准、构建和浏览器结束后复验。Overview 专项 19/19 通过，完整 `npm run test:brief` 中 Overview 也通过。另一个产品测试 `timing-stage6.test.js` 的 1,000 单元、5,000 时序点建图用了 502 ms，超过原 500 ms 门槛，整组退出 1。该测试不加载插件。
- `product4.log` 的时序单文件复验为 26/27，耗时断言测得 569 ms，当时 96 核服务器一分钟负载为 113.77。随后标准 `npm test` 退出 0，3,809 项通过、0 失败，仅 Darwin 专项跳过。Overview 和时序标注在完整套件中均通过原限时。`product4.sh` 最后检查单文件结果，因此组合退出码仍为 1。此次未改变产品实现、计时代码或测试阈值，不能据完整套件通过推断满载时单文件耗时稳定。
- 文档复核用 `npm run test:docs` 及独立脚本，核对本节表格与原计时、逐 PID 求和、SHA-256、两份浏览器导出和对应的命令退出码。

## 迁移前修复与复验

2026-12-12 以 `10239bdf` 的复核为起点。下文[迁移前复核](#迁移前复核)保留当时的问题和反例。本轮只改参考插件、可选验收和本文档，产品工作台的独立提交 `a4debaf0` 也纳入集成复测。未引入默认依赖或更改 Windows 发布输入。

### 五项实现修复

| 问题 | 首遍检视和修复 | 第二遍检视及复测 |
| --- | --- | --- |
| 无路径误报 `f32970ec` | 按位追踪结束后投影路径相关赋值，保留打包记录的依赖 | 空路径跳过网、端口和连接的复制。覆盖不连通、无关常量、纯赋值链、截断和源数据不变。真实 `u_left → u_repeat` 不返回伪证据 |
| 诊断阻塞停止 `44e1373b` | 旧插件在满管道下 RPC 超时。新实现对管道独立非阻塞打开，对 socket 按次禁止阻塞和 SIGPIPE | 保留共享描述符标志和宿主信号状态。满管道、满 socket 均可正常停止，恢复消费后核对原异常和脱敏，读端关闭也不破坏 RPC。普通文件仍受磁盘时延影响 |
| 连接内存放大 `8d96d679` | 引脚、信号、切片、拼接和别名共享原始 JSON 预算 | 预扣移到复制前，消除单段和拼接的额外深拷贝。512 MiB 下实测 4 类正常及超额样本，失败只记一次原始异常且旧图逐项不变。两轮峰值 87,728 / 86,668 KiB，另跑长信号、别名预算及同阶段 Python 对照 7/7 |
| 层次分页放大 `c5254813` | 借用不可变定义，队列共享祖先路径，按稳定 BFS 顺序重放，页内复制前检查响应预算 | 补齐 64 层仍有后代的截断标记、超长请求 ID 的完整响应开销、单节点超限错误、值数和转义字节触顶续页。15 层 × 每层 65,530 字符、10,000 个子实例、limit=1 的用例与其他层次测试一起在 512 MiB 下完成，整组峰值 144,168 / 143,308 KiB |
| 游标长度单位 `c5254813` | 游标收发都按 4,096 个 UTF-16 单元校验，保留 HTTP 字节限制 | 1,500 个汉字的作用域生成超过 4,096 字节的游标，可续至下一页。超长、错作用域和非法偏移被拒，无法编码的续页明确标记截断 |

### 验收缺口与失败回放

远端目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_fixes_10239bdf`。以下日志相对该目录的 `dc_runs/`，同名 `.sh` 记录命令，`.exit` 记录退出码。Linux、GCC 11.4、Node v24.16.0、Yosys 0.53、Chrome。构建和测试参数见[迁移手册](../../examples/yosys_adapter/cpp_plugin/README.md)。

- **G1、G3、G4**　`8a648b3e` 统一 trace、受检复制、编码和后续层次查询的取消计时。发送前打点，超过 100 ms 即失败，精度保留到原始时钟刻度。真实 HTTP 使用 2,048 个 XOR 单元、两条已被接受的连接、单个查询，从首次被接受的取消发送前至完整响应解析结束。要求 `-32008 / CANCELLED`、登记清除、同 ID 可复用。没有用取消未知 ID 代替。
- **故障注入**　`negpipe.log` 复现原管道阻塞。第一轮 `asan1.log` 出现 UBSan vptr 诊断但 CTest 退出 0。新增检测后旧二进制在 `guardneg.log` 中退出 8。另一次复测发现失败监听器可能先于客户端返回就关闭。修复 `d8112929` 保留描述符耗尽注入，在监听线程保存原异常并等待连接返回，恢复描述符、join 后校验原异常。`asprobe2.log` 中 10 次连续通过。保留常规 30 秒、sanitizer 120 秒及停止时限。
- **G2、G3、G5**　`5aeb43dc` 要求 50 路 graph/trace 与 20 次发布重叠，两类都必须在发布期间成功返回 revision 5 的真实节点。全拒绝、仅单侧成功、尾部才成功和无法归因的连接故障均失败。单独持写锁验证 `PROVIDER_BUSY`，淘汰后验证 `STALE_REVISION`。旧 overlay 经真实 SSE 从 revision 1 到 5 后得到 `timing.stale-revision` 且禁止关键高亮，新 overlay 为 fresh。数值 STA 和完整跨层能力另由产品 `test:live-provider` 覆盖。
- **浏览器与诊断**　首轮发现自动滚动会干扰日志点击，改用稳定序号与键盘展开。新前端需显式打开 Advanced 和 Mapping Compare，保留原始超时和可见性检查。`d56e4c6a` 增加真实宿主和代理命令行、输出分块及退出阶段的凭证检查。Show Path 在 `sel → u_blackbox` 上发出跨层 RPC，消费同一个请求的完整响应，显示黑盒部分结果和实际连线。停止真实宿主后核对 502、SSE 断连、原错误栈与原因、Compare 几何及相机不变。没有宣称插件能穿透黑盒或提供 STA。

两轮 `browser8.log`、`browser9.log` 均退出 0，独立观察器和并发验收测试各 35/35。下表原始证据在 `combined/dc_runs/phase4_yosys_cpp_plugin/<目录>/acceptance.json` 和相邻的 `browser/`。两轮真实主机退出 0，未强制终止，未留下临时网表。

| 目录 | 总请求 | 成功 | 发布中 graph / trace 成功 | 明确 503 | HTTP 取消 ms | 管道 / socket 满时停止 ms | JSONL 行 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `run-Dy8WaB` | 550 | 392 | 194 / 194 | 158 | 2.093092 | 1 / 1 | 48 |
| `run-IKc5IM` | 550 | 372 | 185 / 185 | 178 | 0.660488 | 1 / 1 | 48 |

### 目录耗时和构建门禁

在 `tsan3.log` 中，原目录 `Acquire` 的 p95 为 13.003 µs，测试按原 10 µs 门槛失败。复核确认只有成功提交才消耗版本号，按数量或字节淘汰只会移出最早的连续前缀。`d94f25b7` 用双端队列按版本差直接索引，保留锁内共享句柄、锁外析构，新增空目录、未来版本、失败发布后连续性、按字节淘汰及历史顺序回归。稀疏版本号不能直接沿用这个索引。

每组 `ctest --test-dir dc_runs/<构建目录> -V` 两轮，均 6/6、退出 0。首轮另对 HTTP 和目录测试连续各跑 5 次，任何失败都会中断。构建未报编译警告，最终两轮检索日志未发现 sanitizer 错误。常规和 sanitizer 的全部在途取消样本最慢为 15.9503 ms。

| 构建目录 | 日志 | 第一次 p50 / p95 µs | 第二次 p50 / p95 µs |
| --- | --- | ---: | ---: |
| sdk，Release + Yosys | `sdk4.log`、`sdk5.log` | 0.045 / 0.062 | 0.044 / 0.059 |
| core，无 SDK Debug | `core4.log`、`core5.log` | 0.122 / 0.177 | 0.135 / 0.186 |
| asan，ASan + UBSan | `asan4.log`、`asan5.log` | 0.235 / 0.413 | 0.323 / 0.435 |
| tsan，TSan | `tsan4.log`、`tsan5.log` | 1.838 / 5.757 | 1.807 / 5.601 |

每次测量一个读取线程与一个发布线程并行，保留 16 版，按最近秩统计 100,000 次完整 Acquire，包含等锁与解锁。Release 两轮窗口内各发生 2,160 / 4,478 次发布，96 逻辑核，负载分别为 104.87/101.02/96.70 和 104.66/101.41/97.01。完整调用最大值分别为 32.846 和 12,575.4 µs，受系统调度影响。**小于 10 µs 的判断只针对 p95**，没有证明每次调用或写锁持有时间都小于 10 µs。

### G7 公平对照

目录优化前批次 `repetitions-jWgSrR` 的五轮降幅为 71.95%、68.14%、67.24%、69.21%、70.10%。更换目录后重新执行完整的 `node examples/yosys_adapter/cpp_plugin/tests/benchmark_repetitions.mjs`。最终插件 SHA-256 为 `179db0b480cad1b8b32dfaeda5961fb76c7bcab53dde647a8cd74b14f70eb1ff`。两批次退出 0，见 `perf1.log`、`perf2.log` 和 `phase4_yosys_cpp_plugin/repetitions-K3ktjq/acceptance.json`。每轮同机同阶段，1,024 单元、16 个保留版本，3 次预热、20 次交错计时，不筛样、不替换轮次。独立读取五份原始报告，核验插件、脚本、5 份 Python 文件和报告 SHA，重新排序计算 p50/p95 和逐轮严格 >50% 判定。

| 轮次 | C++ 查询 ms | Python 查询 ms | p50 降幅 | C++ 发布 ms | Python 发布 ms | 发布后 RSS KiB，C++ / Python |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 113.98 / 175.91 | 404.72 / 783.97 | 71.83830% | 252.43 / 295.00 | 772.41 / 1088.25 | 303652 / 127748 |
| 2 | 127.29 / 182.45 | 395.38 / 676.35 | 67.80679% | 249.10 / 291.16 | 803.64 / 1056.65 | 306480 / 130600 |
| 3 | 131.10 / 178.54 | 388.64 / 795.11 | 66.26761% | 236.61 / 275.94 | 823.00 / 1123.25 | 301636 / 129456 |
| 4 | 119.45 / 168.44 | 398.90 / 717.08 | 70.05398% | 245.18 / 300.76 | 735.11 / 1017.17 | 304900 / 127704 |
| 5 | 117.04 / 141.30 | 368.05 / 617.03 | 68.19947% | 273.65 / 305.97 | 856.05 / 1081.06 | 301476 / 127108 |

耗时按 p50 / p95 列示。规范化载荷 3,141,449 字节，实际载荷 C++ / Python 为 3,141,495 / 3,141,648 字节。计时包含 HTTP 和客户端 JSON 解析。最终批次期间一分钟负载由约 105 降至 100。C++ 保留完整 DTO 的 RSS 更高。结论限于该环境和样本，迁移到内部仓需要用真实网表和负载重新测量。

### G6 产品回归与三阶段矩阵

- `unit1.log` 对应复核时的产品代码，`npm run test:brief` 为 3,725 通过、1 跳过、0 失败。同步独立前端提交 `a4debaf0` 后，`unit2.log` 为 3,758 通过、1 跳过、0 失败。`product2.log` 的架构检查、`npm run test:live-provider`、`npm run benchmark` 均退出 0。默认 native-layered 的 1,024、4,096、8,192 单元全图全部 routed，零违规。未在 src、native、tools 或默认 npm 入口发现对本示例的反向引用。
- 远端持续满载。首轮 `npm run test:mapped-cases` 前段有 7 个严格 mapped 超时，退出 1，见 `matrix.log`。独立运行的 `stages2.log` 在 dp_003、dp_018、dp_019、dp_020 的 mapped Bus 和 Bits 共出现 8 次超时。Windows 完整命令成功后停止这份重复运行，记录了 147 个通过项、8 个超时和退出 143。该轮没有完整报告，不计通过，也不与其他轮次拼接。
- 按远端算力不足例外，Windows Node v24.12.0 独立解包 `c5254813` 的已提交产品代码与测试。首次准备遗漏 `tests/e2e/display_scene_hit_probes.mjs`，补齐同一提交的测试依赖后从第一项重跑。原始 manifest SHA-256 为 `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。只重定位 RTL、Verilog、同阶段 JSON、Liberty、Yosys 二进制的文件路径，逐项核对文件哈希和其他字段。未重新综合或修改输入，未在 Windows 执行 Linux 二进制。
- **Windows 全量命令** `npm run test:mapped-cases` 退出 0。严格 mapped 47/47，最长 12,670 ms。自动续跑 47 个设计 × proc/coarse/mapped 计 141 份输入，Bus/Bits 282/282，每阶段 94 项、每种模式 141 项，最长 dp_020/mapped Bus 15,663 ms。原 45,000 ms、全图、零硬违规和禁止回退均通过。用 `stageMatrixEvidence` 和发布策略的 `validateCheck` 独立复核。报告、空失败 JSONL、日志及重定位清单保存在远端 `windows-gate/`，临时输入已清理。重定位清单 SHA-256 为 `7a918865a93e89af25a44e66a99829c0ecc1a9b16688bba1e0849ad711bde37f`，组合指纹为 `512abb47e380722906f6250c1f0076d9ad0cf7a091421c177696e670e5fd8d6a`。此处复核单项证据，未制作新 Windows 发布包。

- **后续工作台提交**　`065e8769` 更新了跨层端点和快照目录。原测试在 `latest2.log` 中因错误文案变化失败，`ecab0ccd` 改为核对完整的新提示、Reload 可用、两个失效下拉框和 Compare 禁用，并继续核对保图、502、SSE、JSONL。没有更改任何等待时限。`latest3.log` 和 `latest4.log` 的 `last/dc_runs/phase4_yosys_cpp_plugin/run-TjWsob`、`run-d9MRGh` 都退出 0，各 35/35 个 Node 测试、48 行 JSONL，HTTP 取消为 1.962234 / 1.405598 ms。该版本架构检查 600 个模块、1,688 条依赖，缺失、越界、环均为 0，独立 `latestLive.log` 的真实浏览器产品回归退出 0。该提交后的复验聚焦产品和插件集成，上述 Windows 矩阵的检出版本仍为 `c5254813`。用新版本的发布检查器复核同一份 Windows 报告，282 项全部通过。
- `latest1.log` 的全量单测退出 0，3,765 通过、0 失败、1 跳过。文档检查见 `docs1.log`、`docs2.log`、`docs3.log`。

## 迁移前复核

2026-12-12 复核提交 `82f89938`。以[计划](../plans/yosys_cpp_inprocess_plugin_plan_2026_12.md)第 7–11 节为验收口径。主线程提取、只读快照、HTTP 与宿主分层可作为内部仓参考。下列问题仍在该提交中，移植前应先补齐对应回归。复核未改变插件、运行时或时限。

### 实现问题与复验条件

| 优先级 | 触发条件与影响 | 修复后如何验收 |
| --- | --- | --- |
| P1 层次分页内存 | [Provider.cpp](../../examples/yosys_adapter/cpp_plugin/Provider.cpp) 的 `Hierarchy` 在 100–107 行为每个节点复制完整祖先路径和参数，继续下钻时还会把路径保留在队列中。第 123 行才按 limit 取页。即使 limit=1，单个 65,530 字节祖先名在 10,000 个子实例的路径中也会重复约 625 MiB。此为代码推算，未执行耗尽内存实验。 | 遍历前校验游标，限制队列、路径和返回数据，按页构造 DTO。以长路径、宽层次和小页测峰值，验证稳定顺序、续页、取消及预算不足的明确结果。 |
| P1 提取连接时的内存 | [YosysRtlilExtractor.cpp](../../examples/yosys_adapter/cpp_plugin/YosysRtlilExtractor.cpp) 第 282 行对每个引脚调用 `Signal(signal)`，第 339 行的展开预算默认空，只有第 319 行的别名分支传入预算。大量引脚连到同一条长名称网时，每条引用都会重复 canonicalId 和 displayName。[目录](../../examples/yosys_adapter/cpp_plugin/SnapshotCatalog.hpp) 第 46 行在整个模块构造后才检查 JSON 限额。这是静态确认的分配风险，尚无峰值实测。 | 在连接构造前计入重复字符串的累计开销。对长名高扇出网做有内存上限的宿主测试，验证超额发布明确失败、旧版本可读，合法样本与 Python 仍一致。 |
| P1 停止阻塞 | [宿主诊断](../../examples/yosys_adapter/cpp_plugin/YosysPluginEntry.cpp) 第 47 行在 RPC 线程同步写 stderr。真实宿主启动后将 stderr 管道填满，查询已失效版本，再执行 stop。关闭 socket 后 RPC 断开，等 1.2 秒仍未收到停止确认。排空管道后立即收到 `NGB_PROVIDER_STOPPED`，宿主退出 0。[服务端](../../examples/yosys_adapter/cpp_plugin/LoopbackHttpServer.cpp) 第 171、538 行的 join 仍依赖该写操作完成。 | 使用有界且不会阻塞工作线程的诊断出口，保持宿主共享描述符的原有行为。覆盖管道满、恢复消费和正常日志，等待期间也应能停止并回收全部线程。 |
| P2 无路径误报 | [SubgraphTracer.cpp](../../examples/yosys_adapter/cpp_plugin/SubgraphTracer.cpp) 第 341 行保留原模块全部 assigns。两个不连通单元、无边界且未截断时，独立的 `n=a` 也会被[工作区](../../src/app/provider_workspace_query.js)第 68 行视为路径证据。用该输出形态实测 JS 投影为 `partial`，去掉无关赋值后为 `no-path`。 | 在 trace 输出边界只保留查询相关赋值。测试不连通单元、无关常量和别名，并确认合法的纯 assign 通路仍可见。 |
| P2 游标单位不一致 | [Provider.cpp](../../examples/yosys_adapter/cpp_plugin/Provider.cpp) 第 128 行生成游标按 UTF-16 长度计，第 116 行接收时按 UTF-8 字节计。父路径含 1,500 个汉字时，按生成格式构造的游标为 1,543 个 UTF-16 单元、4,543 字节。JS 响应及续页参数校验均接受，C++ 输入条件会拒绝。 | 收发两端按契约使用相同长度单位，另保留 HTTP 字节上限。覆盖多字节续页、错作用域和超限输入。 |

### 验收证据与缺口

- G1、G2、G5 在 `mfs-remote` 的 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_audit_20261212_82f89938` 重新构建并验证。Release 插件和无 SDK Debug 各 4/4 CTest，观察器 32/32，Python 别名对照 7/7。真实 Yosys 0.53 和 Chrome 的 `run-mT5Ci8` 验证了层次、Overview、Pin 双向导航、历史 SVG/Canvas Compare、busy/stale 保图及 39 条 JSONL，宿主正常退出。日志在 `dc_runs/` 下的 `build*.log`、`ctest*.log`、`observer.log`、`alias.log`、`browser.log` 和 `diag-pipe-audit.log`。
- G3 的真实 50 路、20 次发布共发出 985 次请求，967 次成功、18 次 HTTP 503。当前 [plugin_e2e.mjs](../../examples/yosys_adapter/cpp_plugin/tests/plugin_e2e.mjs) 第 178–199 行只要求两类请求均发出，全部被拒也可能通过。应分别断言 graph 和 trace 有成功结果，并把无法归因的连接错误与明确容量拒绝分开。
- YAC-03 的 100 ms 门槛尚无自动拦截。[CoreTests.cpp](../../examples/yosys_adapter/cpp_plugin/tests/CoreTests.cpp) 第 188–215 行对两种取消只打印是否达标，实际等待上限为 2 秒。[EncodedQueryTests.cpp](../../examples/yosys_adapter/cpp_plugin/tests/EncodedQueryTests.cpp) 的取消等待上限也是 2 秒。此次 Release 两项打印均为 0 ms。计划表的 `yosys_cpp_plugin_e2e.mjs` 实际对应 `tests/plugin_e2e.mjs`。脚本显式取消的是一个未登记的 ID，只断言 `cancelled=false`。还应覆盖在途请求从发出取消到收到 `CANCELLED` 的时延，并验证超 100 ms 时验收失败。
- G6 已核对 `src/`、`native/`、`tools/` 和默认 npm 入口没有反向引用示例。重新检查历史 `b6eb5ab4`、`2ae59310` 的原始矩阵，均覆盖 282 个唯一组合，全部完成布线、零违规、无超时，最长分别为 21,548 和 23,247 ms。两个旧报告均缺新发布检查所需的证据字段，已确认当前校验器会拒绝它们。
- 计划第 2 节的目录锁耗时目标仍缺实测 p50/p95。YAC-05 要求的异常断连保图、YCP-04 所列的旧 timing 失效及跨层路径，不能由 busy/stale、无 STA 的空 overlay 或 Pin 导航证明。产品级独立测试和插件级证据应分开列示。真实 STA、有序 through、精确 pin/bit 与宿主内部跨层追踪仍按第 7 节限定能力。
- G7 重编插件 SHA-256 为 `86a9ba6f888b3665504203f78f3591eed02a385989c33372aaf88981f5a3a5c4`，与 `repetitions-wHpFjE` 相同。核对原脚本、5 个 Python 文件和 5 份报告指纹，从每轮 20 个原始样本重算查询、发布 p50/p95。查询 p50 降幅依次为 50.243733%、53.974782%、55.123847%、54.161251%、51.632706%。本次复算历史数据，没有新增性能批次。

以下各节保留首次交付时的版本和结果。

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
| YCP-05 | 内部 DB 映射、生命周期、预算、错误矩阵、构建嵌入、真实 STA 额外接入要求；两轮文档/代码一致性检视；实测及例外落盘 | `61c1fbfc` |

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
