# EDA 平台 Phase 4–5 执行记录

## 范围和节奏

依据用户提供的三份 `eda_platform_*_2026_12.md` 计划，从已完成的 Phase 0–3 继续。
分支为 `codex/eda-platform-phase4-5`。按工作包独立提交，每个工作包两轮代码检视、修复和复验；
Phase 4 全部 AC 满足前不签收整个阶段，私有 Adapter 由内部仓库独立签收。

## WP-13：Selection Event Stream

实现 Node/Python/C++ 鉴权 SSE、128 条重放、订阅通知、canonical ViewSession 80ms 去抖与串行发布，
及 Tcl 8.5 非阻塞 `OnSelection` / `OffSelection`。Windows 封装复用 Python，实现模块加入离线复制清单。
使用说明见[远程工作台指南](../guide/08-remote-workbench-and-eda.md#选区事件回调)。

两轮检视与修复：

1. 修复 wire envelope 的宿主赋值字段冲突、同文档切模块后的迟到选区、慢请求乱序、跨文档日志去重；
   补 canonical 位段、Compare B、关闭/取消和成功恢复测试。
2. 修复订阅发生在两次 poll 间隙时的通知丢失，Python 原子订阅状态快照、Tcl 回调异常隔离及日志脱敏；
   AIG 显式读取活动 session/unit 身份。重新生成 Native 内嵌资源后复验三宿主。

验证位置：`/home/wzh/my_code/netlistGraphBuilder/eda_platform_phase4_20261211`。
原始日志保存在其 `dc_runs/phase4_live_provider/`，不提交生成物。

| 检查 | 结果与证据 |
| --- | --- |
| 全单测首轮 `npm run test:brief` | 3164 通过、1 跳过、0 失败；`wp13_unit_round1.log` |
| 三宿主真实 HTTP | 3/3；`selection_host_final.log`，含认证/订阅间隙/128 重放/释放/日志 |
| 三宿主真实 Chrome | Node 141ms / Python 138ms / C++ 136ms 点击至事件，均小于 200ms；`wp13_browser_final.log` |
| 浏览器功能与诊断 | canonical 多 bit 区间、Compare B、无 hover 事件、重放通过；实际 Log 详情及 JSONL 保留原异常且无令牌/网表原文 |
| 远程协议 | 60/60；`remote_protocol.log` |
| 原生聚焦 CTest | 4/4；`native_*` |
| Tcl E2E | 4/4，含真实 StartGui→Native→Tcl、回调失败隔离与释放；`native_*` |
| 全单测最终 | 3170 通过、1 跳过、0 失败；`wp13_14_unit_final.log`（含 WP-14 契约 27 项） |
| 架构/文档 | 516 模块、1388 边，未解析/越层/环均 0；文档 1423 链接、missing=0 |
| Windows 离线包 | `release:windows -- -SkipTests -PackageSuffix eda-phase4` 通过构建/资源哈希/启动冒烟；ELK 许可保留 |

限定：`OnSelection` 要求 `StartGui` 管理的会话；只有 `Connect` 的 state 无凭证，明确返回错误。
无订阅者时不采集选区，重放只涵盖已发布事件；`revision` 主题预留供后续 Provider 接入。

Windows 发布门禁遇到两项已有平台测试问题：绝对路径被当 ESM URL，以及只读文件句柄调用 utimes 返回 EPERM。
分别改为 `reporterUrl.href` 和路径版 utimes，保持原断言；本机聚焦 4/4、6/6 通过。
修复独立提交为 `67b0c9a8`。远端完整套件通过后，Windows 打包跳过重复单测，资源校验与内置冒烟均通过。
专用 ZIP SHA-256 为 `4a797fed4a0425a056e5a6b9618f629d3ca688854ea52ee2c6f1843b2818bd10`。

## WP-14：Live Data Provider Contract v1

新增[公共契约规范](../design/live_data_provider_contract_v1.md)、纯 JS 校验器和 27 项聚焦测试。
七个核心只读方法及可选事件均有完整 JSON Schema；安全冻结副本保留 canonical/display/escaped、
多 bit 切片拼接、参数绑定和时序版本，非法 DTO 抛出精确字段路径的 `ProviderDtoError`。

两轮检视与修复：第一轮消除端口校验 O(n²)、属性顺序依赖和完整 RPC 的重复复制；
第二轮收紧 cone/path 判别联合、稀疏数组错误路径、层次参数唯一性、trace 上限和时间校验。
独立复核了 parser/IR、只读契约与日志职责边界：纯契约不吞错、不记录数据，后续操作边界保存原异常。
27/27 聚焦、最终完整单测 3170 通过/1 跳过、架构及文档门禁通过，证据同上表。

## WP-15：安全代理、客户端与直接 IR 装载

Node/Python/C++ 支持严格回环 URL、环境/FD 凭证、配对鉴权、固定 RPC/SSE 字节代理、32 MiB/15s/8 并发预算；
Windows 复用 Python 模块。`provider=1` 自动装载真实 Provider 快照，DTO 不经 Verilog/Parser。
ProviderClient 守卫请求 ID、源 revision、模块/occurrence 与取消；IR Adapter 保留结构及 source pin facts。
初始模块定义快照有累计预算；Provider 层次树懒查询、remote cone/path 与实时 timing 交给 WP-16 收口。

两轮检视与修复：

1. 修复 HTTP timeout/busy 分类、损坏 JSON 原文进入异常日志、请求流释放/取消先后、source-less 历史、累计 DTO 预算和客户端重入。
2. 交叉审查修复慢上传/短 Content-Length/断线 socket 取消、原生控制容量和 shutdown 顺序，
   Provider→文件追加丢 IR、旧文档释放及跨层模板遗漏源 pin 方向；实际无语义引脚名/显式覆盖回归锁定。

当前证据（远端 `dc_runs/phase4_live_provider/`）：

| 检查 | 结果 |
| --- | --- |
| 客户端/Adapter 聚焦 | 24/24 |
| 安全代理真实 HTTP | Node/Python 两轮 2/2，C++ 两轮通过；含 env/FD、ps/state/JSONL 无 token、32 MiB、真实 15s、取消/恢复 |
| 浏览器 API 与自动启动 | 真实 DTO→AnchorLayered→SVG/Canvas；零 `.v` 请求、取消/超时/busy/恢复、旧画布保留、Log 详情及 JSONL 脱敏 |
| 首轮完整单测 | 3209 通过、1 跳过、0 失败；`wp15_unit_round1.log` |
| full-node mapped | 47/47、0 违规、默认 `native-layered`（AnchorLayered）；maxLayout 35822ms / maxHeap 812MiB；`wp15_mapped.log` |
| benchmark | 1024/4096/8192 全部 routed/0 违规；三轮中位 pipeline 786.1/3854.8/10987.5ms；`wp15_benchmark.log` |

最终复验完成：全单测 3220 通过、1 跳过、0 失败；521 模块/1404 边，未解析/越层/环均 0；
文档 1426 链接、missing=0。原生重新生成前端内嵌资源，完整 CTest 10/10；
Python/C++ 真实浏览器 API、自动启动、故障恢复、SVG/Canvas、Log/JSONL 均通过。
Windows 自包含包构建/资源校验/启动冒烟及实际 EXE 的鉴权 Provider RPC 透传通过，ELK 许可保留。
ZIP SHA-256：`5dd8f6ffbd4b91a17bc02653ae2ae1e37abb88172a660878cb956588f93b6d14`。
此为 WP-15 当时的验证快照；整个 Phase 4 的最终签收见文末。

## WP-16：实时层级、局部查询与时序新鲜度（已验收）

标准库 Mock、多根 canonical 层次分页、源/请求生命周期、SSE 可用版本通知及 STA 上下文已接入。
revision 事件保留已显示源及相机，先停用旧 effective timing，再以不调用布局的共享 presentation 更新标注。
sourceTiming 保留源事实；Single/Compare 使用同一事务。Focus/路径实际消费 Provider ROI，原 fullGraph 保留。
可选 traceOrderedPath 能力承载最多 32 个有序 through 点；不支持的 Provider 明确拒绝，不伪造 STA 路径。

两轮独立检视与修复：

1. 修复多 top 下 root/path 歧义、同 revision 来源替换后的旧 disposer、失效 netTiming 残留、
   Dataset/画面状态不一致、双侧 state/Host 回滚、早期 composition TDZ 及原 JSON/RPC cause 二次日志泄露。
   首轮完整单测 3332 通过、3 失败、1 跳过；失败的跨层组合和旧 fixture 源绑定随后修复并复验。
2. 用真实 Chrome 检视修复合法 unknown/未连接引脚测量、几何角色 ID 冲突、DOM 混入 ArtifactStore、
   timing remount 丢选区、源 Inspector/remote selection 串 occurrence、旧 ROI 冒充新版源及有序 STA。
   派生连接 ID 与 module/path/canonicalId 分开；路径展示复用共享层次 Overlay，Provider 失败不触发 ELK。
   最终平台检视补齐跨浏览器 realm 请求 ID 隔离，并修复 Windows Python 读完 Connection:close 响应后
   再访问已关闭 socket 的 502；真实 HTTPResponse + Windows socket 规则的 7 项回归与实际 EXE 均通过。

| 最终检查 | 结果与原始证据 |
| --- | --- |
| 完整单测 | 3404 通过、1 跳过、0 失败；wp16_unit_windows_transport_final.log |
| 架构/文档 | 未解析/越层/环均 0，文档 missing=0；wp16_arch_final.log / wp16_docs_final.log |
| Node / Python / Native 真浏览器 | 各 9 阶段通过；live_provider_node.json / live_provider_python.json / live_provider_native.json |
| 源身份与 STA | u0/u1 同名门 typed selection/remote/Inspector 源 tail/Open 正确；ordered throughCount=1；旧 revision 立即去红且相机/视图保留，显式刷新恢复 |
| 大图与日志 | 2101 cells 自动 Canvas、独立 SVG 2101 cells；实际 Log 详情/JSONL，凭证及原文泄漏 0、.v/.Timing 请求 0、pageErrors 0 |
| full-node mapped | 47/47、违规 0/120、native-layered/noCollapse=true；maxLayout 17054ms / maxHeap 826MiB；wp16_mapped_final.log |
| 基准 | 1024/4096/8192 三轮均 routed/违规 0；pipeline 中位 407.1/2025.4/5703.6ms；wp16_benchmark_final.log |
| 原生及低版本兼容 | host CTest10/10；当前资源 glibc2.17 构建、无动态 C++/GCC 依赖、CTest10/10、空 PATH 单文件通过；compat/build_final.log |
| 真实 Tcl8.5.13 / 8.6.12 | 各生命周期3/3、OnSelection4/4、DC 快捷命令真浏览器链通过；compat/tcl85_browser.log / tcl86_browser.log |
| Windows 离线包 | 从 WP16 暂存树隔离构建，资源哈希/启动/实际 EXE 鉴权 RPC/事件游标通过，ELK 许可保留；未包含后续契约或 Yosys 示例 |

不同运行负载不可据基准记录宣称性能提升。远端证据根为本记录前述任务目录下 dc_runs/phase4_live_provider/。
Windows 验证输出留在本地 ignored dc_runs/phase4_release_source/ 与 dc_runs/phase4_live_provider/。
最终 ZIP SHA-256：2eae2b00f95a35bf3d89ba05995ac27737f0079eceb0f9c1d6dda9a06ae1fdcc。
WP-16 的上述结果属于已提交基线。后续 WP-16b/WP-17 的真实历史 Compare 已完成专项验证，
最终完整单测按下文容量例外在 Windows 通过；当前分支仍须补齐最终 mapped 与 benchmark 后才能签收整阶段，
不能沿用本表旧统计代替。

## WP-16b：可选 Yosys 参考实现（真实历史 Compare 已验证）

独立外部进程实现及 Tcl 桥已完成两轮检视；真实 Yosys 0.13 持久会话运行六步 pass，revision 1–6，
DTO→IR→默认 AnchorLayered→SVG/Canvas、GUI→SSE→Tcl→同一 Yosys select/stat 已验证。
最终公共 main 复验 9.21s（runner 10.74s）：29 个 SVG/29 个 Canvas 单元、实际 Shell select/stat 选中 1 cell、31 条结构映射证据，运行目录没有生成 `.v/.sv`。
最终报告 dc_runs/phase4_yosys_adapter/run-rDBqsy/acceptance.json，日志 browser_final.log；默认 provider 为 native-layered。
本包不提供 STA 或可选 C++ Plugin 档。基线独立提交为 `61bfa645`。
WP-17 的独立历史扩展接入后，真实 Yosys 已在同一持久会话中保留并列出 revision 1–6 的实际元数据，
经实际 Snapshots 对话框比较 `proc@3 → abc@6`，没有以新版设计改写旧 revision。
标准 RPC 返回 13 个结构映射组，实际 UI 显示 Provider Mapping 及 2 个 restructured 组；
未提供 STA 时不显示 Slack delta。原有 29 SVG/29 Canvas 单元和 Tcl→Yosys select/stat 选中 1 cell 的链路仍通过。
该轮 actual UI 用时 11.94s（测试 runner 13.37s），证据为
`dc_runs/phase4_live_provider/yosys_snapshot_actual_ui_r2.log` 与
`dc_runs/phase4_yosys_adapter/run-LHPGZv/acceptance.json`、`snapshot_compare_proc_abc.png`；
Verilog 中间文件为 0。该实际设计自然产生 added/removed/restructured，五类完整矩阵由 WP-17 Mock 覆盖。
原始证据在远端 `dc_runs/phase4_yosys_adapter/`，示例从默认 Windows 包逐项复制清单排除；含示例源码的隔离发布树再次构建通过，Windows 可选命令明确 skip、默认包不含 yosys_adapter。
两轮检视覆盖持久进程所有权、原始 process/派生 JSON 区分、参数/位身份、选择列表 memfd 安全、busy/cancel 与日志。

## WP-17：Live Snapshot / Mapping-Aware Compare（开源侧验收）

开源侧实现独立的 `ngb-provider-snapshots/1.0` 扩展、真实保留版本目录与结构映射，
在 Live 状态行选择历史 A/B revision 后，通过各自不可变文档和 source lease 进入 Compare。
当前 Single 的源、选区和相机保留；snapshot scope 不改写 canonical module 名称。
Snapshot/Mapping RPC 由客户端显式注入 codec，Node/Python/Native 代理仍只转发有界字节。
五类 added/removed/replaced/rewired/restructured 共享 SVG/Canvas 高亮，N:M 组保留成员集合，
点击组只提交两侧精确 Focus roots，不展开成笛卡尔配对。Provider/JSON/结构启发式来源明确标注，
结构映射不构成形式化等价证明；同一 STA corner/mode/unit 才比较各自 worst path slack。

公共接入材料为[虚构 C++/Python Adapter 指南](../guide/10-live-snapshot-adapter.md)及
[历史扩展规范](../design/provider_snapshot_extension_v1.md)。指南使用公开契约和虚构类型，
不包含私有 EDA SDK 或真实设计；历史保留、锁、取消、诊断和包隔离有明确边界。

两轮独立检视与修复：

1. 检视纯契约和映射事实校验、共享预算及 source 生命周期，修复跨侧文档/模块库/Timing 读取、
   Provider 句柄进入历史或 Artifact 的风险、过期来源处理、候选双侧挂载与回滚边界。
   映射文件施加声明及实际 32 MiB/UTF-8 预算；无效引用、scope/version 不匹配和原 JSON SyntaxError
   由拥有边界保留原异常，降级到结构启发式且不替换源。面板代际隔离旧文件读取/错误，
   隐藏普通 Compare 的空映射面板，安全读取异常 getter，日志接收器失败不遮蔽原错误。
2. 真实 Chrome 暴露并修复非模态 Snapshot 对话框被 Inspector handle 遮挡、跨 source 历史导航
   丢失 Promise/最终 render 收据、退出 snapshot 后普通 Compare 仍使用旧 choices 和派生状态。
   关闭时清理旧 Timing/occurrence/query/选区引用，普通 Compare 重建原来源 choices。
   补齐 source-owning 诊断、历史 unavailable 保留旧 pair、空 Focus 侧及 2:3 根集合、取消静默、
   SVG/Canvas 共享颜色和独立 SVG 导出。测试等待新 presentation 提交而非旧 Host 的 idle 状态，
   仅对相机往返的浮点误差使用 1e-8 容差，canonical source 字段继续严格比较。
   启动器错误监听同步安装，不存在 binary 的原始 ENOENT 故障也能清理 Mock 并退出。

### 已通过的真实验收

以下日志以远端任务目录为根；ignored 日志、图像和发布产物不提交。
三宿主运行同一 `tests/e2e/mapping_compare_e2e.mjs`，没有用页面脚本替换产品状态、DTO 或 RPC。
阶段用时只作正确性运行记录，不能作为 benchmark 或性能提升结论。

| 检查 | 结果与证据 |
| --- | --- |
| Node actual UI | 9/9，阶段合计 26.367s；`dc_runs/phase5_mapping_compare/mapping_compare_node.json`，`dc_runs/cleanup_final_node.log` |
| Python actual UI | 9/9，阶段合计 28.791s；`dc_runs/phase5_mapping_compare/mapping_compare_python.json`，`dc_runs/cleanup_final_python.log` |
| Native actual UI | 9/9，阶段合计 25.271s，使用最终 glibc2.17 binary；`dc_runs/phase5_mapping_compare/mapping_compare_native.json`，`dc_runs/cleanup_final_native.log` |
| 独立 SVG 导出 | Node 3 阶段通过；从 SVG/Canvas 两种后端分别导出 A/B，共 4 份真实 file:// 独立 SVG，6/7 cells、5/6 个映射成员，逐 RGB 与 live 配色一致，外部 HTTP 请求 0；`dc_runs/phase5_mapping_compare/mapping_compare_node_export.json`，`dc_runs/phase5_mapping_compare_export.log` |
| 默认 Provider 回归 | 原 AC-16 Node 9/9，包含源 ROI/STA/故障恢复、2101 cells Canvas 与完整独立 SVG；`dc_runs/phase5_default_provider_regression.log` |
| 拥有边界聚焦 | 面板/共享高亮/独立映射夹具 22/22；`dc_runs/phase5_mapping_owned_focused.log` |
| 真实启动失败 | 不存在 Native binary 时保留原 ENOENT、Mock 清理、约 1.67s 退出，无未处理 error event；`dc_runs/phase5_mapping_startup_failure.log` |
| glibc2.17 最终包 | 最终清理修复后的资源已重新编译，ABI 2.17/无动态 C++ 或 GCC 依赖、空 PATH 下 Python 10 项及 Tcl ready/status/stop 通过；最终 binary 用于本轮 Native 9-stage。CMake 维护测试见下表原始超时及独立复验 |
| Windows 最终离线包 | 最终暂存源码构建，553 个输入中 552 个 SHA-256 完全相同，catalog notice 仅 CRLF 转换，所有 JS 字节一致；实际 EXE 鉴权 RPC/事件游标/前端哈希、四份许可通过，state 凭证泄漏 0；本地 `dc_runs/wp17_windows_release_cleanup_final.log`、`dc_runs/phase4_live_provider/windows_phase5_acceptance.json` 及 `dc_runs/phase5_mapping_compare/final_package_source_hashes.json` |
| 最终完整单测（容量例外） | 清理修复后 Windows 3538 tests：3521 通过、17 跳过、0 失败，75.603s；本地 `dc_runs/phase5_unit_windows_cleanup_final.log`。Linux 原始计时失败及平台特有测试覆盖见下文 |

三宿主各九阶段的实际覆盖为：

1. Live rev1 已显示，收到 rev2 通知后保留 Single source/selection/camera。
2. 读取真实历史 1/2，五类变化、A/B 独立 headers、6/7 cells、2:3 单组及 Slack -0.12→+0.04 ns（delta +0.16 ns）。
3. 真实 Canvas fit 与 middle detail 绘制五种共享 CSS 色，读取实际像素验证后切回 SVG。
4. 五类组逐次点击，两侧精确 roots 为 0:1、1:0、1:1、1:1、2:3，空侧有明确 Focused 结果。
5. 历史 back/forward 保留 A/B 绑定；反向 pair 后目录真实 HTTP 500 保留原 pair，恢复后重新取得历史源和原 roots。
6. 各侧独立 documentId/revision，selection JSON 往返及 Timing 数值匹配，未把 B 的源或指标挂到 A。
7. 真实慢 HTTP 候选被取消，已显示 pair 保留，取消不记 error/warning。
8. JSON mapping 成功导入；无效引用、scope/version 和损坏 JSON 共 4 条 warning，实际展开 Log 与 JSONL 保留原 stack/SyntaxError cause，凭证与原文泄漏 0。
9. 退出后恢复原 Single；普通 Compare 的 choices、Timing labels、source 文档及无映射高亮状态正确。

三宿主 pageErrors 和 `.v/.sv/.rpt/.sdc` 源文件请求均为 0；JSON mapping 文件是显式测试输入。
Windows ZIP 为 `NetlistGraphBuilder-v1.9.1-win-x64-phase5-snapshot-compare.zip`，
SHA-256 为 `7d1887d0fa8db05c3a6a6cbfdfb1d3677d5574d7bd78aa29cfe42fa33467039f`。
该包构建使用 `-SkipTests`，完整单测另行执行并按上表记录；平台包验证与下列单测、mapped 及专项结果共同构成签收证据。
ELK/VIZ/GRAPHVIZ/EXPAT 四份许可证的 SHA-256 均与源文件原字节一致。
本次 Git index 文本为 LF；全仓另有 6 个未改动的 CRLF/mixed 冻结 AIG 研究资产，
其中 `docs/research/assets/` 下 4 个、`tools/research/aig_fast_layout/core_curve_geometry.mjs` 与
`core_visibility.mjs` 两个均受 `-text` 属性保护，按冻结约束原样保留，不声称全仓零 CRLF。

### 最终门禁与开源侧签收

根复核额外修复自动 supersede、install 返回 false 和外部 AbortSignal 取消时的清理异常漏记。
新增 4 项先红后绿（25 pass/4 fail → 29/29），共享真实 view 事务 9/9，根独立复核共 38/38；
保留取消结果、有效 pair 和旧 request/document 归属，原 error/cause 记一次 warning，普通 AbortError 静默，
日志接收器抛错不影响新 pair。最终三宿主 9-stage 已使用此修复后的前端，旧报告保留为 `_precleanup.json`。

共享 Linux 服务器的原始失败保留，未降低性能阈值或延长 timeout：完整单测两轮为
3532 pass/1 fail/1 skip，唯一失败是原 Overview 三次访问 `< 50ms` 断言（84.11ms）。
独立远端为 114.68ms、固定 CPU 为 124.19ms，本机同 fixture cold 为 23.165ms；
当时 96 logical/48 physical 核、load 67.84、约 64 runnable，多个非本任务 Python 满核。
远端最终 mapped 为 44/47，dp_020、sop_014、sop_015 在原 45s 超时，违规 0，load 66.66；
`dc_runs/phase5_mapping_compare/wp17_mapped_final.log` 保留这些失败，串行命令未继续运行 benchmark。
依据 AGENTS 的远端容量例外，运行前说明原因后，本机依次完成全量单测、47 例 mapped 和三档 benchmark。
这些结果不宣称跨机器性能改善，也不改写 Linux 的失败分母。

| 最终门禁 | 结果与证据 |
| --- | --- |
| 单测与平台覆盖 | Windows 3521 pass/17 skip/0 fail；额外 16 跳过为 symlink 权限 9、Linux 生成 5、POSIX 强杀 1、权限删除 1，均在 Linux 原全套中通过；Darwin 实机检查 1 为两边共同跳过。最终清理与 view 聚焦 Linux 38/38 |
| full-node mapped | Windows 47/47、违规 0/120、默认 `native-layered`（AnchorLayered）、noCollapse=true、原 45000ms timeout；maxLayout 12255ms/maxHeap 638MiB；`dc_runs/phase5_mapped_windows_final.log` |
| benchmark | Windows 串行三规模各 3 轮，1024/4096/8192 全部 routed/违规 0；pipeline 中位 423.0/1507.9/3583.2ms；`dc_runs/phase5_benchmark_windows_final.log` |
| 架构与文档 | 552 模块/1524 边，未解析/越层/环均 0；文档 1456 links/missing=0，外部 URL/锚点不在工具检查范围 |
| 最终原生资源 | 编译/ABI 2.17/空 PATH 独立 10 项与 Tcl 通过；同一最终资源的 CTest 9 项通过，ngb-cmake 在共享服务器原 120s 超时；在 host Clang14＋GCC11 标准库下同一完整维护脚本通过（仍为子进程90s、总120s上限）；`dc_runs/phase5_mapping_compare/wp17_cmake_clang11_final.log`。GCC/兼容环境的两次120s及host GCC首编译90s原始超时另保留，不声称最后兼容环境的单次 CTest 10/10 |
| 真实业务与安全 | Node/Python/Native 最终各 9/9；独立导出、默认 Provider 和真实 Yosys 证据见上表；实际 Log/JSONL、请求、异常栈和凭证脱敏已验证 |
| 开源隔离 | 扫描 1384 个自有文件/6722 条依赖，未分类 SDK/DB 候选 0；C++ 头仅 std/POSIX/本仓/vendored nlohmann。6 处已有 synopsys 字符串为公开 GTECH 分类，非 SDK 引用。新增样本为 synthetic，既有公共 mapped/EPFL 未变；`src → Yosys Adapter` 引用 0；`dc_runs/phase5_mapping_compare/public_isolation_scan.json` |
| Windows 最终包 | 上述最终 SHA-256、实际 EXE 与 553 输入核对通过；646 文件/650 条外 ZIP/554 条 stdlib ZIP 均无 Yosys 资源，四份许可证原字节哈希一致 |
| Git 与换行 | 本次显式暂存路径、diff check、UTF-8/BOM 和 index LF 检查通过；原始三份用户计划保持未跟踪且未修改，6 份既有冻结研究资产按原字节保留 |

静态隔离扫描记录可证明的依赖和样本来源；未提供私有符号字典，不将其称为能识别任意公司内部命名的审计。
本次签收覆盖开源 Phase 4（AC-13–16、16b）与 Phase 5（AC-17–18），
WP-17 随本执行记录所在提交交付；语义工具/Physical Overlay 按 WP-18 的预留契约范围签收。
私有 Adapter 的数据库接入、内部构建和内部样本由内部仓库独立签收。

## WP-18：只读语义工具与 Physical Overlay（已验收）

新增 10 个拟议语义工具的设计及 A/B/C 权限、取消/上下文/审计规则，并核对当前实际 184 条命令。
纯物理 DTO 契约不被现有运行时路径导入，校验源版本、单位/DBU、物理 frame、估算线长、拥塞和密度。
两轮自检修复未知 key 诊断泄露、原点加 bounds 溢出、limits getter、共享预算及过大数组枚举。
远端及本机轻量聚焦 11/11；两轮独立复审确认无阻塞问题。最终完整单测3404通过/1跳过已覆盖本契约，
文档无缺链、架构零违规。已独立提交 `4be39cb8`，只提交设计/DTO/测试，
不把预留契约称为已交付的语义工具服务或运行时 Physical Overlay。

## 后续状态

WP-15 基线提交 `e2c15d54`；WP-13 为 `ad2b0c94`、WP-14 为 `5e034aa6`。
WP-16 已提交 `203a75ab`；WP-16b 基线已提交 `61bfa645`，真实 `proc@3 → abc@6` Snapshot Compare 已验证。
WP-17 已完成两轮检视及最后清理诊断复核，最终单测、mapped、基准、三宿主和离线交付证据见上表。
开源 Phase 4–5 按上述容量例外及预留范围签收；WP-18 已独立提交 `4be39cb8`。
用户追加要求先完成开源侧；本次不以私有 Adapter 仓库为前置条件，私有交付仍由内部仓库独立签收。
