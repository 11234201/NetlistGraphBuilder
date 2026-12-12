# Yosys C++ 性能与 Overview 原时限收口

日期：2026-12-12。依据用户追加要求，继续处理[上一轮两项例外](../progress/yosys_cpp_plugin_execution_2026_12.md)，不放宽任何既有阈值、fixture、数据规模或预算。源码起点 `5523b2ed`；既有未跟踪 QA/frontend 文档和目录均保留。

## 节点与验收

| 节点 | 行动/假设 | 必须满足的条件 | 状态 |
| --- | --- | --- | --- |
| YPF-00 | 固定源码、原基准与失败证据，分解准备/复制/编码/发送成本 | 新远端隔离副本；原 Overview 50ms 和原公平 benchmark 不变；profile/原始日志可复现 | completed |
| YPF-01 | 消除低访问预算 Overview 的无关全量准备，保持源图与查询语义 | 原 `hierarchy_overview.test.js` 原50ms断言通过；完整 npm 原阈值通过；排列/预算/原诊断/取消不回归；必要映射/三阶段矩阵/基准/浏览器与发布验证 | completed |
| YPF-02 | 根据真实1024单元 DTO profile 优化 C++ 数据面重复工作 | 零第三方依赖；DTO/作用域/版本/字节预算/不可变快照/取消与失败日志不变；既有 CTest/sanitizer/真实 Yosys/UI 通过 | completed |
| YPF-03 | 在同一原公平基准上连续复验并收口 | 至少5轮连续运行，每轮1024单元、16真实保留版、3预热/20交错样本、同阶段完整DTO对照、查询p50改善严格>50%；全部原始结果保留，不挑选成功轮次 | completed |
| YPF-04 | 同工作区外部提交改变 Python 参考实现后核对最终集成 | 修正实际复现的混合自指alias差异，非assign DTO严格不变；新旧反例/真实集成通过；在最终提交版本重新冻结连续5轮，保持原基准及>50%门禁 | completed |
| YPF-05 | 补齐用户指出的既有三阶段完整矩阵 | 固定47设计、proc/coarse/mapped共141输入，Bus/Bits共282严格profiles；同阶段JSON语义对照、全图路由/SVG/源IR不变、原45s、禁止fallback、无过滤/重试 | completed |
| YPF-06 | 根据最终低负载批次失败继续优化共享JSON编码 | 不变字节语义/Unicode/所有预算/取消/原异常owner；无正文缓存/COW；新代码双轮检视、focused/sanitizer/实际插件验证后重新冻结5轮，每轮严格>50% | completed |
| YPF-07 | 修正真实浏览器RPC观测的异步数据丢失 | 同请求原reader自然EOF/真实envelope、HTTP200及UI提交scope/geometry；CDP取消事实不变；有界原异常/JSONL/seal收尾；不放宽时限及原正反向断言 | completed |

每节点完成后两轮检视、修复、复测和本地提交。检视一关注拥有边界/算法/语义/复杂度；检视二关注失败路径/并发/取消/内存/回归。变更确有触发时补原 owning boundary 回归，不为低影响文档或纯镜像逻辑堆测试。

## 测量边界

- 远端：`/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_perf_followup_20261212`；原始基线和候选构建分目录，全部日志/二进制留服务器。
- 原 Overview 计时包含原调用实际工作，不把全图准备挪出计时来制造通过；不只靠预热/CPU绑定/降低并发负载掩盖问题。可用阶段 profile 解释开销，但验收仍是原测试。
- 性能仍测完整 HTTP→客户端 JSON parse，保持双方真实 pass、保留数、FIFO、20次交错采样和退出结果；profile 不代替端到端验收。记录每轮 p50/p95、payload、RSS、负载、版本。
- 原始未达标结果不覆盖。若一次变更对语义或 scope 有风险，先补反例/失败注入再优化。
- Overview 属于产品图变换，除 focused/default/architecture/docs 外运行原 full-node mapped、benchmark、真实浏览器和发布输入触发的 Windows 验证；C++ 插件继续独立且不进入默认发布依赖。

## 已有事实与待验证假设

- 原完整 npm：3536 pass/1 fail/1 skip；唯一 Overview 原50ms断言全套111.65ms、独立57.43ms。它在极低访问预算下仍准备所有 source/signal 索引（待 CPU profile 定量）。
- 原公平查询 p50 改善50.72%/48.24%，不足以签收稳定>50%。静态路径含 `ScopedModule` 全 DTO 深复制及 `Json::Dump` 重复校验/编码，尚需真实 DTO 分段计时确认占比。
- 当前服务器负载约112（96逻辑CPU）；记录为环境信息，不以此替代修复或放宽原时限。

## YPF-00 基线实测与决策

- 新隔离目录完整固定基线 Release 构建成功；原公平脚本未改，`benchmark-aJkPC9` 查询 p50 C++131.97/Python234.61ms，改善43.75%，p95 155.99/284.25ms；发布120.66/486.54ms。`dc_runs/benchmark-baseline.log` 与其原始 JSON 保留。
- 原样 Overview 同文件复验失败（`dc_runs/overview-baseline.log`）。旧副本8次cold profile为40.97–79.16ms，CPU累计热点是完整 immutableSnapshot/信号query/interval tree准备；仅邻接sourceIndex约3.4ms/cold。原始 `dc_runs/overview_profile/before.cpuprofile` 留旧 Yosys 插件目录，不能与候选覆盖。
- 从真实 C++ Provider 抓取1024cell/3,150,711bytes DTO，独立 `QueryProfile.cpp` 在新目录16满版本、3预热/20次测得 p50：ScopedModule copy23.53ms、Handle24.57ms、Dump32.06ms、释放12.42ms、完整socket收包88.02ms（诊断不含客户端JSON parse）。文件 `dc_runs/profile_module.json`、`query-profile-before.json`；捕获辅助脚本一次路径错误已纠正，不改被测实现。
- 选择 C++ 窄投影编码：共用验证/登记/Dispatch，借用并pin不可变module，仅覆盖scope字段，编码结束再cleanup，保留完整共享JSON预算/取消/原异常；不用全局COW或无界缓存。
- Overview 文件在定位期间被另一活跃chat同步修改；本chat暂停写这些源文件，先只读复核并向用户协调所有权，不覆盖或暂存对方变更。C++优化与隔离基线可独立继续。

## YPF-02 实施与复验

- 共享 `HandleRequest`/`Dispatch` 生命周期，HTTP 使用 `HandleEncoded`。完整模块查询只借用 `shared_ptr<const Snapshot>` 固定版本并覆盖 occurrence/root 字段，直接经原 JSON Encoder 生成完整 envelope；不新增 raw JSON 缓存或全局 COW。其它查询保持 owned 模型，原 `Handle` API 不变。
- 借用编码保留全部 values/depth/UTF-16/bytes 预算、转义与 forbidden-key 校验；token/版本句柄活到编码结束，清理后再确认取消；原编码异常在 Provider owner 一次记录、保留 RPC id，不重复 HTTP error。
- 两轮独立代码检视及 root 复核无未解决问题。新增 EncodedQueryTests 验证逐字节/Parse等价、scope隔离、源不变、四预算、淘汰句柄和在途取消；HttpTests 核对原异常及 exactly-once 归属。
- Release 4/4（3.76s）、ASan/UBSan 4/4（26.28s）、TSan 4/4（79.06s），零编译警告。真实综合/全部RPC/50路混合并发及完整浏览器通过（`run-dCzc0g`：Pin、SVG/Canvas、真busy/stale、Log/JSONL38rows/secret0）。
- 相同真实 DTO 分段 profile：原 owned Handle/Dump/free 约24.57/32.06/12.42ms；候选 HandleEncoded34.92ms（仍含完整编码），socket完整收包88.02→35.89ms。这些诊断数字不替代原 HTTP→客户端JSONparse的五轮公平验收。
- YPF-03 严格5轮退出0，逐轮改善59.65%/61.41%/58.01%/59.02%/66.44%，均>50%；所有原始样本/退出/源码与二进制指纹经独立重算。详细结果和仍等待的Overview项见[收口记录](../progress/yosys_cpp_performance_followup_2026_12.md)。

## 最终集成追加边界

等待外部 Overview 提交期间，其 Python DTO 修复已改变部分自指alias：仅输出连续非identity片段，避免把保留的自身位写成额外驱动。隔离诊断7例有4例C++/Python assigns不等、其它字段严格相同，源于C++仍输出整线assign。新增YPF-04修复同一提取边界，保持旧五轮与旧Python副本不变；外部提交后在新干净副本完成真实DTO和严格5轮验收。不修改原benchmark、门限或旧失败记录。

外部修复现已提交：Overview `75f26328`、Python alias `dfd1d50c`，完整集成基线 `32729e20`。本chat按用户指定等提交后才补写Overview测试：去掉无效option重复执行，新增实际超过4096位细节预算的4098位compact重复pin反例；原fixture/50ms不动。提交版focused18/18，补回归后19/19通过，完整门禁进行中。Python新增本地依赖 `yosys_trace_projection.py` 也纳入新批次指纹闭包，原benchmark文件不变。

测试与指纹修正已提交 `b6eb5ab4`；Overview节点两轮检视、完整npm3559 PASS/0 FAIL/1平台SKIP、真实错误日志/旧图保护、full-node mapped单轮47/47/零违规、默认三规模benchmark与Windows包输入审计均通过。最终C++ Release4/4、默认已提交Python oracle7/7及完整浏览器也通过，其后严格5轮未达标，继续优化并补齐三阶段矩阵；全部日志/状态见[执行记录](../progress/yosys_cpp_performance_followup_2026_12.md)。

## 最终复验未达标与补齐矩阵

- `b6eb5ab4`完整五轮 `repetitions-5JftgO` 已结束：p50改善53.96%/52.33%/47.14%/48.33%/48.23%，仅2/5达到严格门槛，批次exit1。原始20样本/退出/负载均独立重算；不能用旧高负载批次或平均值签收。继续YPF-06优化逐字符Quote的重复写入成本，保留完整共享校验，不改原基准。
- 用户指出此前已增加三阶段门禁。本轮只执行了旧47份mapped入口，遗漏了既有[完整三阶段矩阵](../reports/netlist_stage_regression.md)，现以YPF-05补齐并独立报告282项，不能以47/47代替。
- 复用已固定的141份真实输入，manifest为 `/home/wzh/my_code/netlistGraphBuilder/netlist_stages_20261208/dc_runs/generated/manifest.json`，SHA `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。runner继续校验RTL/Verilog/JSON/Liberty/Yosys全部SHA，在冻结b6源码运行原45s完整矩阵；原始结果留新目录，不覆盖旧证据。
- b6补验完整282/282通过，之后并行chat提交了6个网表/渲染运行时修复，故在最新已提交JS `2ae59310` 再跑一整轮：282/282、各阶段94/94、Bus/Bits141/141、0违规、原45s、无过滤/重试/fallback。第二轮完整单测3574 PASS/0 FAIL/1平台SKIP，Overview19/19与真实错误日志/旧图保护、架构/文档均通过。此JS与C++提交 `6fe90843` 的产品runtime完全相同。
- 新C++候选 `6fe90843`：只做bulk Quote及host-free core的内联隐藏，SDK target不变，302个SDK导出/RTTI/vtable集合不变；不改UTF8校验/预算/缓存/协议。双轮检视、Release/ASan/UBSan/TSan各4/4、默认Python oracle7/7与实际宿主通过。真实浏览器首跑在RPC观测处超时而UI已进入目标并Ready，保留失败并以YPF07修正collector后再做最终完整5轮。
- 最终收口：新候选完整连续5轮 `repetitions-wHpFjE` 每轮严格>50%（50.243733–55.123847%），原样本/退出/SHA经两位reviewer及root重算。最小裕量仅0.243733个百分点，结论限于既定样本和环境，旧失败不覆盖。观测修复 `36e0f3cc` / `613275d7` 经两轮审查、32/32 focused及两轮完整真实浏览器通过（含提交后复测），使用同一86a9ba6f插件；实际Pin/Compare、busy/stale、JSONL39/secret0/source0、clean退出均保留。产品完整门禁冻结2ae59310，后续并行frontend变更另属其任务。
