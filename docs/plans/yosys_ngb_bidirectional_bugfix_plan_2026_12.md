# Yosys ↔ NGB 动态测试问题归因与修复计划

创建日期：2026-12-12。状态：**已完成修复与验收；18 项缺陷、D01/D02、G01–G08 与原 14 项核查均已关闭。mapped 首轮一次超时及原门槛复跑结果完整保留，见第 8 节**。

范围：Python 参考 Provider、Tcl/启动工具链、QA 场景输入，以及相关的共享日志和 Netlist 语义边界。独立进行中的 `examples/yosys_adapter/cpp_plugin/` 工作不并入本轮统计，也不因同属 Yosys 集成而被覆盖或重构。

D02 已定位到层次概览的信号索引构建。本轮只调整有直接区间证据时的查询路径，前端流畅性与取消机制的整体改造由并行计划跟进。

关联：[原始动态场景](yosys_ngb_bidirectional_qa_scenario_2026_12.md)、[排障路由](../DEBUGGING.md)、[Live Provider 指南](../guide/10-live-snapshot-adapter.md)、[Shell 联动指南](../guide/11-shell-bidirectional-workflow.md)、[Provider 契约](../design/live_data_provider_contract_v1.md)、[多 bit 设计](../design/multibit_netlist_design.md)、[日志验收规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。

## 1. 统计口径与结论

发现统计基于北京时间 2026-12-11 晚至 12-12 凌晨的动态证据；12-12 初次整理时只读复核 Python/Tcl/核心实现，核对时 HEAD 为 `e4c88ee1`。下表保留发现时证据等级；后续实现与复验单独记录，不将原失败证据改写为通过。

**发现时共建立 15 个工作项：13 项确认缺陷，另有 1 项能力决策和 1 项性能诊断。** 本节保留初始归因；实施补验新增 B04–B08 后，最终为 **18 项缺陷（P1 4、P2 14）与 2 项决策/诊断，共 20 个工作项**，全部关闭。

| 分类 | 数量 | 证据等级 | 说明 |
| --- | ---: | --- | --- |
| 核心/Adapter 集成缺陷 B01–B03 | 3 | 动态复现 + 源码/既有契约核对 | alias 伪驱动、历史选区误用、busy 重复错误日志 |
| 参考工具链与 QA 驱动/夹具缺陷 Q01–Q09 | 9 | 动态复现 + 源码核对 | 控制通道、生命周期、参数、寻址、时序与规模等问题 |
| 启动器参数失效 Q10 | 1 | 本轮补充静态确认 | `ngbBin` 被接收但实际 launcher 选择没有使用它；修复前补动态负向复现 |
| 能力决策 D01 | 1 | 行为已复现，支持范围待明确 | Yosys vector 算子的显示识别与分析依赖，不直接算已确认推断回归 |
| 性能诊断 D02 | 1 | 验收失败已复现，性能根因未定 | 50 ms 断言两次失败，不能直接断定算法新增回归 |
| **合计** | **15** | **13 项缺陷中：12 动态、1 静态** | 缺陷为 P1 4 项、P2 9 项；D01/D02 按 P2 排程，单独统计 |

P1：身份/连接正确性或阻断可靠测试与退出；P2：功能步骤、诊断、夹具或支持范围问题。目前无证据定为 P0。

按**可独立修复和验收的根因单元**计数，不按失败日志数或测试脚本中的 FAIL 数累加：

- owner 回执错位、异步 selection 回执无人消费合并为 Q01。
- owner EOF 后仍运行、`qa_cleanup` 挂起合并为 Q02；启动失败回滚放入同一生命周期修复包。
- 同一次 busy 的 warning 重复为 error 是 B03 一个问题，不算两项。
- 时序文件的非法 `@root` 与错误参数模块作用域合为 Q06，关闭时必须同时解决。
- Q05 模块导航与 Q06 时序匹配分开；Q08 选区前提与 Q09 路径端点也分开，修复其中一项不能关闭另一项。
- B01 与 D01 分开：消除伪驱动不会自动获得向量算子的组合语义。

与上一轮报告的两处变化：B02 原先谨慎记为“历史语义风险”，现结合已有指南“禁止把旧版本选区应用到当前设计”的明确契约，升级为确认集成缺陷；Q10 为新增静态确认项。**是否为新引入回归尚未确定**，不能用这份统计推断引入版本。

动态证据不都等于完整浏览器端到端：B02 的专门反例是向真实 Tcl `Forward` 注入带 revision/side 的事件，核对其转发字段，再调用真实 `Provider.select` 验证错误同名命中；该反例未经过实际 Compare 点击/SSE 与 owner 控制循环。完整闭环明确列为修复验收，不能提前声称已经覆盖。

## 2. 缺陷台账与归因

### 2.1 核心与 Adapter 集成

| ID / 优先级 | 现象、证据 | 根因与拥有边界 | 修复完成条件 |
| --- | --- | --- | --- |
| **B01 / P1** | rev3 的 `lo_y[7:4]` 被报告 multiple-drivers；rev6 也有伪多驱动/循环。 | `yosys_dto.py` 为整根向量生成 alias，只跳过整根 `rhs==lhs`；混合 concat 中的 identity 位仍产生 `x=x`，分析随后把 alias.Z 与真实输出当成两个驱动。根因在 **RTLIL→DTO 转换**。 | 只消除已证明的 identity 位；保留非 identity 的有向片段。实测伪驱动消失，真正多驱动/组合环仍明确 Partial。 |
| **B02 / P1** | 注入带 rev3/A 的 changed 同名事件后，Tcl 转发丢失来源字段；真实 Provider.select 能选中 live rev4 同名对象。旧 deleted 对象因不存在才被拒绝。 | `selection_bridge.tcl → owner select → Provider.select` 缺少来源校验，不能靠 module/localId 证明历史对象。违反 [宿主身份约束](../guide/10-live-snapshot-adapter.md#106-启动tcl-与分发隔离)。`YosysSession.select` 的失败原子性另需补验。 | GUI 来源请求在同一写锁内校验版本/作用域后 select；旧版本即使同名也拒绝。实际选择/统计失败也回滚旧 selection，不能仅在校验失败时保留。 |
| **B03 / P2** | 同一次 PROVIDER_BUSY 先记 `provider.request` warning，又记 `focus replace` error；两条保留同一原异常。恢复/保图本身正常。 | `provider_client` 已记录 warning；`ui/process_log_controller.js` 只把 error 登记到原异常关联表，外层 `remote_workbench` 的 `onlyIfUnreported` 因而失效。根因在 **共享诊断关联/去重边界**。 | 同一故障恰一条 warning、零 error；失败 receipt 仍真实返回；原 stack/cause 和两个请求层的关联不丢失。 |

### 2.2 参考工具链、驱动与夹具

| ID / 优先级 | 现象与原报告编号 | 根因/拥有边界 | 修复完成条件 |
| --- | --- | --- | --- |
| **Q01 / P1** | Stage1 返回 started，Stage2 读到 Stage1 completed（F1）。 | QA 与 selection 共用 owner 管道，但 `qa_send_owner` 每次只 gets 一行，无统一读取者与 id 分发。 | pass 只由本 id 的 completed/failed 结束；selection、进度、错误和 EOF 不抢占其它请求；Tcl 事件循环持续工作。 |
| **Q02 / P1** | `qa_cleanup` 6 秒内不返回，owner EOF 后 Provider 继续服务（F4）。 | Provider 控制线程退出不等于 HTTP/Yosys 停止；Tcl 对仍存活进程的双向管道 close 等待，且 catch 隐藏清理失败。 | 正常停止、EOF、信号、启动中失败和重复 cleanup 都有幂等、有界且可观察的资源释放结果；失败不打印假成功。 |
| **Q03 / P2** | 默认 `holdMs=2500` 被拒绝（F2）。 | helper/计划与 Provider 的 1000 ms 上限不一致；同步 helper 也不适合留出真实锁忙交互窗口。 | 默认使用现有允许值，并提供开始/完成分离的测试操作；2500 仍被拒绝，不扩大 Provider 上限。 |
| **Q04 / P2** | 慢查询注入触发 KeyError，未产生延迟（F3）。 | helper 发 `delayMs`，Provider 接受 `milliseconds`。 | 字段一致；现有 0–3000 ms 边界及非法输入验证保留，延迟/取消真正到达 Provider。 |
| **Q05 / P2** | `gui_open_module core_pipe` 找不到模块（F5）。 | Tcl 场景硬编码源 RTL 名，实际设计仅保留参数特化 canonical 模块名。 | 从真实 occurrence/模块查询定位；不让产品用模糊匹配把多个参数变体混为一体。 |
| **Q06 / P2** | before/after 的 @root 未支持，core_pipe scope 也不匹配特化模块（F6）。 | 时序夹具与 [当前格式](../design/timing_format_spec.md#31-格式一列式文本格式tabular-text推荐日常粘贴与脚本流式生成)、真实 scope 不一致。 | 使用受支持的指令和真实 scope；hi/dup 分别 -0.280/-0.070 ns，A/B 的 y 分别 -0.42/+0.08 ns；预期漏配与意外漏配分开统计。 |
| **Q07 / P2** | LANE16 最大单模块 258 cells；128/256 分别 660/15，不能触发 >2000（F7）。 | 重复 XOR 累积可被大幅化简，层次总数也不等于当前 Whole 单图规模。 | 新大型配置的真实指定模块在 abc 后及实际 Whole 图都达到目标；脚本预检查计数，不足即拒绝“自动 Canvas 已验收”。 |
| **Q08 / P2** | 聚焦后 zoom 报 NO_SELECTION，或可能缩放无关旧选区（F8 前半）。 | `focus replace` 不建立 selection，而 helper 随即调用 `selection zoom`。 | 显式选择本次对象或使用明确的 Focused 定位能力；无选区/旧选区两种前提都定位本次瓶颈。 |
| **Q09 / P2** | 多 bit 裸 a/pipe_q 触发 ENDPOINT_NOT_FOUND（F8 后半）。 | 脚本把源信号名当成 Show Path 的 endpoint key。 | 通过 `path find` 的真实 key、方向和位区间建立查询；不拼接猜测位号，不默认拿第一个模糊匹配。 |
| **Q10 / P2，静态确认** | `qa_init yosysBin ngbBin` 设置 NGB_LAUNCHER_BIN，wrapper 从未读取该变量。 | 启动 API 与 `start_provider_gui.sh` 的 launcher 选择失配。 | 显式 launcher 实际被用于 start/status/cmd/stop；非法路径在创建 Provider 前失败。既有 Node wrapper 用法仍可用。 |

### 2.3 能力决策与性能诊断

| ID | 已确认事实 | 尚不能下的结论 | 处理与关闭条件 |
| --- | --- | --- | --- |
| **D01 / P2** | 多个 Yosys vector 内部算子成为 blackbox；rev3 重收敛 scope 仅 1 个 gate。`graph_operator_profiles` 没有 Yosys 精确 profile，`cellRole` 也只允许基础 gate。 | 不能直接称“未知算子 fallback 出错”；也不能把所有 `$` 类型或 vector 单元一律当组合门。 | 当前场景范围不变时，必须明确支持子集/组合依赖并补能力，使原 D5 验收通过。若明确决定不扩展能力，记录范围变更与限制，原 D5 保持未通过；“决策完成”不等于原验收关闭。 |
| **D02 / P2** | 单元套件 3538 项中 3536 PASS、1 FAIL、1 SKIP；Overview `<50 ms` 断言实际 84.82 ms，聚焦复跑 68.79 ms。 | 尚不能分清真实计算超限、索引冷启动、并行负载或测试计时敏感，更不能直接称新增性能回归。 | 在同一远程环境分解索引构建/遍历/展示成本，对比固定版本；算法问题按边界修复，测试设计问题须保留等价性能门禁和证据。不能仅放宽阈值消除失败。 |

### 2.4 实施补验新增问题

2026-12-12 的完整补验又确认 B04–B08 五项独立缺陷。发现时的 13 项统计保留；当前缺陷台账扩为 **18 项（P1 4、P2 14）**，加 D01/D02 共 20 个工作项，不将测试驱动假设错误计入其中。

| ID / 优先级 | 动态证据与根因 | 拥有边界与完成条件 |
| --- | --- | --- |
| **B04 / P2** | 真正 rev3 的 D5 有两条见证，SVG 有 a/b/shared 角色；切 Canvas 后可见 35 nodes/153 items、已完成绘制且结果仍选中，但 overlay paintedPixels=0。原高亮函数只遍历 SVG DOM。 | Netlist 将路径角色投影为通用 viewport highlight groups；Canvas 复用 scene 索引和主题绘制。两分支、共享段、选区、Compare 侧别、清除与 SVG 导出一致；异常由 bridge 记录原 error。 |
| **B05 / P2** | 独立 escaped scalar 与真实 vector 同名时，UI 使用 qualified net key 区分身份；把该 UI key 原样发给 owner 无法选择真实 Yosys net。 | 共享 Provider 引用解析器用既有 signalIds/sourceName 事实生成显式 source reference，事件保留原 UI ObjectRef。scalar、slice、pin、escaped/参数名均精确映射；不在 owner 猜测去反斜杠，也不新增所有 alias 的代表几何定位。 |
| **B06 / P2** | 真正双击 `u_sram.addr` 命中引脚后，黑盒有接口声明便被当成有实现，进入空 `sram_macro`。旧观察没有覆盖这个具体入口。 | 显式 blackbox 事实进入共享层次模板与导航资格，pin/body/remote implementation 入口一致拒绝并保留旧图；正式接口、范围与显式 module open 的接口检查能力保留。普通空模块不按黑盒处理。 |
| **B07 / P2** | 大型 Focused trace 只返回 36 cells+6 ports，却保留全模块 5,494 nets/1,064 assigns，投影出现 3,523 节点；2,955 个节点与任一保留 cell 都不连通。 | Provider.trace 在 DTO 转换后投影必要引用与 alias 依赖闭包，保持 canonical 身份、标准端口、常量与切边事实。512 的 source cell+port 预算本身未违规，源 IR 也未突变；不能在 app 再做 cone 或按显示数量删端口。 |
| **B08 / P2** | 真正 rev6 的匿名门在 Rectangles 中，body 宽 220，而实例 caption 实测宽 237.13，左右各溢出约 8.57 并压到 pin；Conventional 只有短 gate caption，旧观察不足以验收这个分支。 | 共享 Netlist 文字 primitive 对实例 caption 采用已有 text fitting，SVG/Canvas/独立 SVG 同步；保完整 source name、tooltip、Inspector/copy 与测量/布局不变。短 caption 不强制拉伸。 |

## 3. 不计入缺陷数的观察与覆盖缺口

以下不是本轮新增 bug；修复过程中不能为了让原计划“全绿”改变这些正确边界：

- 转义 scalar 的 DTO/IR 是单 bit；它 alias 到 `dbg_out` 而没有独立几何网，不是误拆成 4 bit。先补可独立绘制、实际参与逻辑的 escaped scalar 用例。若要支持所有源 alias 定位到代表几何，作为另一个需求评审；必须保留原 ObjectRef，不能静默改成代表网身份。
- Single SSE `side=null`、`selection get` 的 `sourceRevision` 是当前契约；SSE envelope 才用 `documentRevision`。
- 跨层查询返回明确 Partial/未知距离、Yosys 无 STA 的空 overlay、派生区间 `Route net` 返回 INVALID_ARGUMENT 均符合当前能力。
- Refresh 清空旧 history，后退/前进安全无操作；已验证删除选区清空。没有证据表明旧历史被错误恢复，也不能声称已有跨版本历史恢复能力。
- 原始 report 中 -0.49 是故意未匹配项；匹配设计的 WNS 为 -0.42。CSE 的实际关系可为 removed/changed，不要求浅层 Compare 必然产生 N:M。
- raw camera 是 viewBox 单位，frame reframe 不等于 CSS 漂移；实际 timing 加载前后屏幕位置已验证一致。
- 早期测试驱动的选择器、候选 kind、命令名和离线访问假设错误不计产品 bug。`job cancel` 的 ALREADY_EXECUTING 不等于 UI 取消失败；真实 UI 切模块已验证发出 cancel，迟到结果不覆盖新图。
- 首轮 `remote-protocol` 缺 native 二进制属于环境阻塞，实施轮已经隔离构建并验证三宿主协议；Mock 大图/STA 通过仍不能替代真实 Yosys 大图证据。

另建 **8 项补验任务 G01–G08**，不计入缺陷数：

| ID | 补验任务 | 前置条件与关闭标准 |
| --- | --- | --- |
| G01 | 真实大图自动 Canvas、Search-first、Focused+Buses/Bits 预算 | Q07；指定单模块 >2000 的计数与真实 UI 证据。Search-first 按契约可为 SVG，不能把它误判为自动 Canvas 失败。 |
| G02 | 浏览器断线期间实际点击→Tcl 重连重放 | Q01/Q02；Last-Event-ID 对应两次真实选区，回调不重复，断开资源释放。 |
| G03 | timed pin 路径与 Compare 单侧 path+timing SVG | Q06、必要时 D01；先断言实际路径有匹配 pin 记录，再测徽标/颜色/描边/字号，不能仅凭节点徽标通过。 |
| G04 | Golden 源指纹不匹配 | 使用明确不同源/revision，提示清楚且保留旧工作区；同时验证 v5 模块、连接模式与 path 正向恢复，加载后按现行契约 Fit。Golden 不保存 camera。 |
| G05 | tap 位序、bus 区间与 escaped scalar GUI 完整闭环 | B01/Q05/Q09；验证真实源 bit 映射及 GUI→SSE→Tcl→Yosys 对象，避免只查 DTO。 |
| G06 | 大图三档 LOD 与匿名长名 | Q07；低/中/高缩放和 SVG/Canvas 切换，文字不溢出，几何与命中完整、DOM 有界。 |
| G07 | Route net 隐藏/撤销的几何断言 | 真实线段消失/恢复；连接详情和 Focused 源事实不变。已有 Inspector 列表检查不足以关闭。 |
| G08 | native launcher 协议验收 | 在隔离远程环境提供匹配源码的 `native/ngb` 构建产物，再跑既有 remote-protocol；不把缺环境当产品失败。 |

## 4. 修复批次、依赖与交付

所有批次在实施时逐项更新本计划状态与证据。独立提交以可回归边界为单位；不要把全部工作合为一份不可定位的大改动。

| 批次 | 工作项与交付 | 依赖/并行关系 | 退出门禁 |
| --- | --- | --- | --- |
| **R0：固化复现与诊断基线** | 保存 13 项缺陷的最小断言；补 Q10 的真实 launcher 负向复现；启动 D02 成本分解。将可复用的原始 helper 真实链路纳入持久测试。 | 所有实现之前；不重跑无关大规模 workload。 | 新测试证明当前失败，正确行为已有反例；记录代码版本、Provider、环境与预期诊断。 |
| **R1：可信控制与退出** | Q01、Q02、Q03、Q04、Q10；B03 可作为独立共享日志修复并行推进。 | Q01/Q02 优先；Q03/Q04/Q10 可并行，但联调依赖可靠通道。 | 直接 source 原 QA Tcl 连续跑 pass、并发 selection、故障注入和退出，不依赖测试自建 relay 才能成功；busy 恰一条 warning。 |
| **R2：身份与场景寻址** | B02、Q05、Q06、Q08、Q09。新增来源验证与 canonical scope/endpoint 查询，修正场景文档。 | B02 可并行设计，联调复用 R1 通道；Q05 的 scope 查询可供 Q06/Q08/Q09 复用。 | 历史同名对象被拒绝且当前 selection 不变；原始 helpers 完成 D1–D3、D7，不再靠手工适配副本。 |
| **R3：连接正确性与分析能力** | 先 B01；D01 的支持子集/依赖契约定稿后独立实现。 | B01 与 D01 不是互相替代；B01 可与 R1/R2 并行，但 D5 联合验收要两者满足。 | 伪驱动/自环消失，真实歧义不被掩盖；支持范围内 D5 两分支高亮可验证，顺序单元仍是边界。 |
| **R4：大型夹具与回归收口** | Q07，关闭 D02，执行 G01–G08，重跑 Stage0–5、D1–D9、14项清单。 | 大图性能结论依赖前述正确性；G02/G04/G07/G08 可在各自前置满足后提前进行。 | 每项有 PASS/FAIL/BLOCKED 和证据；不把未跑或 Mock 补充记为真实场景通过。所有必选缺陷与门禁关闭后才能宣称整体通过。 |

关键依赖是 `Q01/Q02 → B02 与原 helper 联调`、`B01 + D01 → D5`、`Q07 → 真实大图验收`。B03 与这些可独立并行；D02 从 R0 诊断，不能最后简单调大阈值放行。

## 5. 实施约束与专项验收

### 5.1 R1：Owner 客户端、生命周期与启动器

- owner 管道只有一个非阻塞读取者，复用现有有界 JSON 解析。按 id 分发 started、completed、failed；同步等待由 Tcl 事件循环驱动，selection 回调只发送、不自行阻塞读响应。EOF 唤醒所有等待者；未知/重复 id 不成为下一次调用的返回值。不得增加 Tcllib、`eval` 或 shell 拼接。
- Provider 的 owner EOF、显式关闭、SIGTERM/SIGINT 进入同一幂等停止路径；停止接收新工作、取消 trace、关闭 HTTP、终止/回收自己创建的 Yosys。注意不能在 `serve_forever` 同一线程同步调用会等待该循环的 shutdown 造成新死锁。
- `qa_cleanup` 停止自己持有的 GUI/state、Provider 和订阅，不用其它会话的 defaultState。初始化仅在全成功后发布全局资源；任一步失败逆序回滚本次资源，保留原始 Tcl exception/options，清理失败只附加有界上下文。
- Q03 保留 1000 ms 持锁上限；Q04 保留 3000 ms trace-delay 上限。测试要能在持锁期间开始查询；不能让同步 helper 等待锁释放后才测试 busy。
- Q10 保留显式 launcher 参数的真实语义，start/status/cmd/stop 必须选同一 launcher；同时兼容 wrapper 原有 Node 模式。无效 binary 应在产生后台进程前失败。

验收包括：连续三个 pass 终态 id 正确；`after` 定时 tick 与 SSE 不中断；pass 和 selection 回执不串位；无效命令/EOF 正确失败；正常/重复 cleanup、启动/GUI/Attach 失败、忙时停止、Shell SIGKILL；Provider/Yosys/NGB 与 state 均检查，无孤儿进程。关闭超时预算应作为回归基线，不允许为了通过把 6 秒失败样例改为无限等待。

### 5.2 B02：来源身份必须与 select 原子校验

- GUI owner 请求携带事件已有的 revision、side、typed ObjectRef、occurrence。root/design/snapshot 由可信的托管绑定提供；禁止从显示名或合成 documentId 猜 upstream designId。
- 在与 select 相同的写锁内校验当前版本、root/path、真实 module/object/kind；校验与实际选择之间不得让 pass 改变 live DB。
- 将 `YosysSession.select` 纳入事务边界：现实现先 `select -clear`，read 衍生对象可能直到实际选择/空 stat 后才发现并不存在。同锁不能自动恢复被清空的 selection；应以经验证的合法机制保存/恢复旧选择，覆盖实际选择、Yosys 命令或 stat 失败。该静态发现作为 B02 的原子性验收，不另加一项缺陷计数。
- 旧 deleted、changed 同名、preserved 同名都不能静默作用于当前设计；缺版本的 GUI 请求也明确拒绝。若保留无版本的手工 owner 接口，应单独定义用途，不能作为 GUI 的兼容放行路径。
- 版本不匹配复用现有适当错误语义；若必须新增 owner 专有 code，明确其作用域与结构化诊断，不擅自修改核心 Provider v1 公共枚举。

验收必须走真实 `GUI/SSE → Tcl → owner → Yosys select/stat`，覆盖 A/B、p1/p2、错 root/occurrence/kind、特化/转义名、read 衍生对象、pass 竞争，以及校验拒绝、选择失败、Yosys 命令失败和 stat 失败前后旧 selection 完全一致。

### 5.3 B01：在转换边界修连接，保留分析的硬判断

- 按 RTLIL bit 位置辨认 identity，合并连续的非 identity 区间生成 DTO assign；现有 lvalue/reference 的 signalSpan 能表示片段。只去掉已证明的恒等片段，不能删除整根混合 alias，丢掉真实交换/拼接连接。
- 保留 net 声明、canonical/display/escaped 身份、常量与升/降序映射；转换结果不依赖 netnames/cells 顺序，不改写 snapshot 原始数据。
- 不在 Parser、通用 Render 或 `main.js` 识别此 Yosys 特例；不让 `reconvergence_scope` 忽略真实多驱动/组合环来修补夹具。

小型 RTLIL focused 用例需覆盖整根 identity、部分 identity、非零/升降序范围、交换位序、常量、重复位、escaped scalar 及真正歧义；再经合同规范化→IR→图→分析完整链路验证。复杂度应随输入片段/位证据线性或近线性，禁止所有线网两两扫描。

### 5.4 D01：先定义支持子集，再共享语义

- 精确列出支持的 Yosys 类型、参数、width/signed/control 和 pin 证据；bitwise lane、算术 carry、MUX select 的依赖不能统一猜为全输入到全输出。
- 在 `infer/operator_profiles`、`netlist/graph_operator_profiles` 等共享语义入口消费已有 IR 的 parameterBinding、方向、范围和连接事实；保持 module/user/library/builtin 的现行优先级。不能在 Parser 根据 `$` 名称推断硬件，也不能在 canvas handler 添特殊判断。
- **识别/显示与分析可穿越性分开验收**：仅加 `$add` profile 不会自动改变 `cellRole`；领域分析只消费已验证的组合依赖。`$adff` 等顺序单元继续切断组合路径，证据不足、未知型、接口冲突仍保守降级。
- 紧凑区间与现有 bit 预算保留，不能无限 bit-blast；语义/缓存版本同步更新。只有该能力契约实际改变时，才更新架构/设计的相关章节。

验收正常及畸形参数、库/用户覆盖优先级、Buses/Bits 与层次模板共享语义、预算截断和取消；真实 soc 的两条重收敛分支在 SVG/Canvas 均高亮，普通选区能清除分析高亮。若无法证成原场景的穿越，必须明确 Partial 原因，不造成功。

### 5.5 B03：只修诊断关联，不吞异常

- 让带原异常的 warning 能参与显式 `onlyIfUnreported` 关联，保留首个拥有者的 warning 级别与 `provider.request` operation。不得把所有远程失败一律降为 warning，也不能吞掉失败 receipt。
- Provider requestId 与 Shell command requestId 可能不同；补关联时使用独立 command 字段，不能覆盖原 requestId/operation。日志清空或条目淘汰后允许同异常重新被报告，独立请求/文档不错误合并。
- 复用 bounded sanitizer；日志 sink 失败不遮原异常；空结果、主动取消、superseded 工作不产 error。

真实 busy 必须实际打开 Log 详情并导出 JSONL：恰一条 warning、零重复 error，保留原 name/code/stack/cause、document/revision/module/occurrence/request 与命令关联；凭据/RTL 正文零泄露。保图、失败回执、重试恢复和取消仍与修复前的正确行为一致。

### 5.6 Q05–Q09：使场景消费真实契约

- 从实际 hierarchy/module/endpoint 查询构造 canonical 参数，不硬编码 `$paramod` 拼写、不做跨参数模糊匹配。Shell 与前端使用同一来源身份；不要通过改变 `focus replace` 的公共选区语义来迁就 helper。
- Q06 优先修夹具/生成方式，不为 QA 擅自扩展 `@root/@occurrence` parser 语法。可按真实 snapshot scope 生成时序输入，或验证现有顶层作用域+显式 occurrence 路径方案；必须同时保留本层与实例隔离测试。
- 故意未匹配的报告行与“图中有对象但没时序”是两类测试；不能要求用户点击一个根本不存在的 cell。分别验证导入诊断与 Inspector 缺时序原因/写 Log。
- D3 在无选区和已有无关旧选区下都要选择并定位当前瓶颈。D2 用端点真实 key，明确本层/跨层及 source direction；无/多候选时清晰失败并保留旧图。
- `.rpt` 没有 Provider revision 绑定，不能仅靠先导入再推进就要求 Stale；使用已有 Mock/模拟的版本化 overlay 验证 stale，Yosys 空 STA 继续不伪造 Slack。

### 5.7 Q07 与 D02：规模和性能证据独立

- 大型配置使用无法被整体 XOR/CSE 消掉、结果真实可观察的独立通路；保留默认轻量档。可新建专用大图夹具/配置，不以 flatten 改变原三层场景的验收对象。
- preflight 记录指定模块的 raw cells、实际 Whole nodes/segments、revision、LANE 配置、Provider。单图不足 >2000 时立即标受阻，不降低 Canvas 阈值、不用各模块总和冒充单图。
- D02 在远程隔离目录分开测冷索引、热索引、有界遍历和展示准备，记录负载及固定版本；先判断 3 次 visit 预算之外是否仍有不必要全图工作，再决定修算法/缓存或测试分层。共享索引按不可变图身份生效，不能修改源图或引入全局过期缓存。
- 不通过放宽路由校验、增加重试/超时、删除样例或降低规模来达标；性能结果与正确性结果分别报告。

## 6. 测试与日志门禁

| 修改边界 | focused / 既有入口 | 额外门禁 |
| --- | --- | --- |
| Owner/Tcl/生命周期/launcher | 扩展 `tests/e2e/yosys_adapter_e2e.mjs`；参考 `ngb_tcl_shell_e2e.py`、`selection_events_tcl_e2e.py` | 必须直接 source 原始 QA helper，不能只让自建 relay 通过；真实正常/失败/取消/退出链路 |
| 历史身份 B02 | 真实 Yosys owner + Tcl；`remote_provider_source_selection.test.js`、`remote_selection_events.test.js` | 旧版本同名对象与 pass 竞争；保留旧 selection；双侧/双页隔离 |
| DTO alias B01 | 新增可选 DTO focused harness；`provider_ir_adapter.test.js`、`multibit_split_full_width_alias.test.js`、`netlist_reconvergence.test.js` | 顺序置换、不可变、真实 rev3/rev6；不能只验证 DTO JSON 可解析 |
| vector 能力 D01 | `multibit_operator_profiles.test.js`、`multibit_operator_integration.test.js`、`multibit_operator_inspector.test.js`、`netlist_reconvergence.test.js` | 支持/拒绝矩阵、共享层次语义、缓存失效、SVG/Canvas D5 |
| 日志 B03 | `process-log-controller.test.js`、`process-log.test.js`、`provider_client.test.js`、`remote_workbench.test.js` | warning 的关联/清空/淘汰/独立请求；实际 Log 详情与 JSONL |
| 时序/场景输入 | `timing-import.test.js`、`multibit_timing_identity.test.js`、`timing_match_diagnostics.test.js`；真实 D1/D2/D7 | 作用域、同模块多 occurrence、故意/意外漏配、路径 pin 与独立 SVG |
| Overview 性能 | `hierarchy_overview.test.js`；必要的有界计数与远程分段 benchmark | 原 50 ms 失败作为基线保留，根因与处理证据齐备后关闭 |

所有正式代码修复跑 `npm run test:brief`（与 `npm test` 同一套件），并跑 `npm run test:architecture`。影响合成设计的图/推断/布局/渲染路径加 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases`；复杂度敏感修改跑 `npm run benchmark`。若影响布局或排序，再加 determinism/fixture invariants；不能拿 benchmark 替代正确性。

核心前端发布输入变化时执行 `npm run release:windows`，保持离线包和 ELK license；仅修改被明确排除的可选 Python/Tcl 示例不自动扩大为发布构建。文档变更跑相应链接检查。

每项修复与功能一起交付结构化失败日志和反例：`operation/code`、请求/文档/版本/模块/侧别、原始 `details.error`、可用 stack/cause、旧状态处理结果；Worker 路径保持等效上下文。正常空结果、取消、过期任务不记 error；同一异常仅在拥有边界记录一次。最终复验实际打开 Log 详情并导出 JSONL。

## 7. 最终复验与完成定义

1. R1 后，原 helper 自身完成 Stage0–5 涉及的启动、pass、故障注入和退出命令链；不能依赖绕开它的临时驱动才能成功。完整 GUI 场景不提前算通过，仍依赖 R2–R4。
2. R2 后，B02 的拒绝用例和 D1–D3/D7 的正向用例同时通过；不能靠静默切换版本、模糊名称或替换源身份“修好”。
3. R3 后分别验收 B01 与 D01。保留原场景范围时，D5 正向两分支必须通过，同时真实歧义、未知型、寄存器边界仍正确保守处理。若 D01 决定不扩展，必须明确记录范围决策，原 D5 及原整体验收保持未通过，不能用决策状态冒充功能完成。
4. R4 后，G01–G08 和原 14 项清单逐项更新 PASS/FAIL/BLOCKED；必选项未执行不视为关闭，环境阻塞与产品失败分开。
5. 全量单测没有未解释失败；D02 有明确结论。新模块/Worker 依赖、full-node mapped、必要 benchmark/发布门禁全部有当前修复版本的证据。
6. 所有测试进程/状态文件清理，原始输入与自动 Provider 产物未被污染；没有退役 collapse/Simple 路径或实例名/坐标特殊修补。

允许分批交付已经独立闭环的修复，但只有必选缺陷与验收门禁均关闭后，才将整轮计划标为通过。若改变能力范围，更新本计划与对应设计契约，不通过删清单项制造完成。

## 8. 证据索引与实施记录

### 8.1 原始失败证据

动态证据保存在忽略的 `dc_runs/`。长期回归所需的夹具和测试随源码提交，完整图快照、发布包及合成临时输出保留在验收环境。本节记录验收基线与结果摘要。

| 证据 | 本机相对仓库路径 |
| --- | --- |
| 原始报告、阶段与14项清单 | `dc_runs/qa_scenario_20261211/report.md` |
| Provider 故障/回执/清理/规模/历史同名对象 | `dc_runs/qa_provider_dynamic_20261211_01/provider_dynamic.json`、`provider_extra.json`、`provider_scale_parent.json` |
| busy 详情与重复 warning/error | `dc_runs/qa_scenario_20261211/browser_log/results.json`、`log.jsonl`、`busy_details.png` |
| 真实 UI cancel、独立 SVG | `dc_runs/qa_scenario_20261211/browser_last/results.json`、`cancel_ui.json` |
| 屏幕位置、真实 mapped Canvas 点击/导出 | `dc_runs/qa_scenario_20261211/browser_finish/results.json`、`viewport_screen.json` |
| 实例时序与 Golden | `dc_runs/qa_scenario_20261211/browser_followup/results.json`、`browser_final/results.json` |
| chooser、Compare 变化簇/联动/版本隔离 | `dc_runs/qa_scenario_20261211/advanced/advanced_summary.json` |
| 删除选区和刷新历史隔离 | `dc_runs/qa_scenario_20261211/history/results.json` |
| unit 及 focused 性能失败、Mock/既有集成补充 | `dc_runs/qa_scenario_20261211/baseline/baseline_summary.json` 及同目录日志 |

原始远程执行快照位于 `/home/wzh/my_code/netlistGraphBuilder/qa_scenario_dynamic_20261211_01`，Provider 专项位于 `/home/wzh/my_code/netlistGraphBuilder/qa_provider_dynamic_20261211_01`。这些失败记录保留，不用修复后的结果覆盖。

### 8.2 实施批次与关闭台账

| 日期 | 批次/工作项 | 状态 | 记录 |
| --- | --- | --- | --- |
| 2026-12-12 | 问题去重与计划 | 已完成 | 13 项缺陷（12 动态+1 静态）、2 项决策/诊断、8 项补验；未实施修复。文档链接检查 10 项、缺失 0；heading anchor 核对无缺失，统计无重复 ID，UTF-8 无 BOM。 |
| 2026-12-12 | R0 | 已完成 | 固化 owner 错位、关闭、启动参数、历史同名、alias、日志和性能反例；后续完整复验又发现 B04–B08，均先保存失败证据再修复。 |
| 2026-12-12 | R1 | 已完成 | 单一非阻塞 owner reader、按 id 分发、事务化初始化/清理；默认 busy 1000 ms 与 trace milliseconds 修正；wrapper 使用显式 launcher。原 helper 故障/退出 7/7，在线大图清理 1/1。 |
| 2026-12-12 | R2 | 已完成 | 选区事件保留来源与 typed reference；owner 同锁校验/选择并回滚失败。参数模块、时序 scope、WNS 选区和 path endpoint 改为查询真实事实；GUI→SSE→Tcl→真实 Yosys 闭环通过。 |
| 2026-12-12 | R3 | 已完成 | 消除仅已证明的 identity alias；定义并实现精确 Yosys 算子子集。补齐 Canvas 重收敛、escaped scalar 来源映射、黑盒导航边界、Focused DTO 投影和长名 fitting。 |
| 2026-12-12 | R4 | 已完成 | 独立大图夹具 abc 后 raw 3407 cells；实际 Whole 自动 Canvas。Overview 原 50 ms 门槛不变。Stage0–5、D1–D9、14 项核查与 G01–G08 见下表；完整门禁和发布验证完成。 |

下表证据路径以 `dc_runs/qa_bugfix_20261212/` 为本机前缀；长期回归保存在源码测试中，详细图、合成输出和大 SVG 留在远程。

| 工作项 | 状态 | 最终修复与反例验收 |
| --- | --- | --- |
| B01 | 已关闭 | RTLIL 按位消除恒等片段，保留其余有向区间。`test_dto_aliases.py` 4/4；真实 proc rev3 有 20 个重收敛结果且 reasons 为空，abc rev6 无伪多驱动/循环；真正歧义和顺序边界仍保守处理。见 `gates/scenario_complete.log`。 |
| B02 | 已关闭 | 同步捕获已提交 sourceScope，微任务/debounce 再校验；owner 校验与 select 同锁。真实旧 A 同名对象被 STALE_REVISION 拒绝，当前 B 可选，退出 Compare 后再点 Single 的 SSE 与 Tcl side 均为 null；实际 select/stat 失败恢复旧选区。见 `identity_alias/browser/revision_replay_acceptance.json`、`identity_alias/browser/compare_exit_acceptance.json`，Python/Tcl 12/12 与相关 JS 43/43。 |
| B03 | 已关闭 | warning 原异常参与 onlyIfUnreported，commandRequestId 独立保留；真实 busy 恰一 warning、零重复 error，详情/JSONL 有原 stack/cause 和 scope，失败回执及保图/重试有效。见 `baseline_checks/summary.json`。 |
| B04 | 已关闭 | Netlist 输出通用 highlight groups，Canvas 用既有 scene/theme 绘制；a/b/shared 像素实测 107/99/107，Compare 仅 A 有分析色。清除分析保留普通 selection/counterpart；失败注入原异常只记一次。focused 33/33，真实三条 workflow lane 3/3。 |
| B05 | 已关闭 | 显式 Provider reference 与原 UI ObjectRef 分开保存。独立 escaped scalar、同名 vector、真实反斜杠、a[7:4]/hi[3:0] 均闭环 select/stat；交叉 concat 以真实 RTLIL bits 核对位序。见 `identity_alias/browser/scalar_acceptance.json`、`scalar_bus_acceptance.json`。 |
| B06 | 已关闭 | 显式 blackbox 在共享导航资格边界拒绝 implementation 入口；pin/body/remote 保旧图并有 scoped warning，接口检查保留，普通空模块仍可进入。19/19 focused 与真实 soc 导航/Compare 5/5。见 `navigation_compare/evidence/green_results.json`。 |
| B07 | 已关闭 | Provider trace 投影必要引用/alias 闭包，源 DTO 不变且保留全部标准端口；36 cells+6 ports 不变，nets 5494→57、assigns 1064→0。零 cell 直连只认方向正确的相同整数 bit，不以相等常量伪造连接。Python 10/10，真实三 workflow lane 3/3，最终 Bits 438/Buses 60。 |
| B08 | 已关闭 | 实例 caption 复用共享 text fitting；body 220 内实际 caption 从 237.13 收至 202.06，完整 source name/copy 保留，SVG/Canvas/独立 SVG 一致。focused 16/16；`history_pages_acceptance.json` 与 `gates/scenario_complete.log`。 |
| Q01 | 已关闭 | `owner_client.tcl` 单 reader/id dispatcher 处理 started/terminal、异步 selection、EOF、未知/重复 id；事件 tick 不阻塞，连续 pass 回执不串位。 |
| Q02 | 已关闭 | Provider 幂等 stop，终止/回收自己持有的 Yosys；launcher 清理 SSE/keepalive，初始化失败恢复旧配置。正常/重复/忙时停止、EOF、信号、启动/Attach 失败与 Shell SIGKILL 验证；真实在线大图 cleanup 822 ms，进程/state 无残留。 |
| Q03 | 已关闭 | 默认 hold 1000 ms，开始/完成分离；真实锁忙可交互，2500/负值仍拒绝。 |
| Q04 | 已关闭 | helper 使用 milliseconds；0–3000 边界、负值和取消均到达真实 Provider 并按契约处理。 |
| Q05 | 已关闭 | `qa_core_occurrence` 查询真实参数模块，helper 不再硬编码 core_pipe；原 D1–D3 与三层 pin 导航通过。 |
| Q06 | 已关闭 | 报告使用支持的 @module 与运行时真实 scope；故意 -0.49 漏配仍单独诊断。hi/dup 的真实 y[0] 分别 -0.28/-0.07，Compare A/B 为 -0.42/+0.08。 |
| Q07 | 已关闭 | `soc_opt_demo_large.v` 独立可观察 lane 默认 8，abc 后单模块 3407 cells；preflight 低计数拒绝，缺 UI 证据明确 uiVerified=0；最终 UI 证据独立测得，见 8.3。 |
| Q08 | 已关闭 | D3 显式选择当前瓶颈后 zoom，无选区/无关旧选区均可定位；D1–D3 原 helper 真实链路通过。 |
| Q09 | 已关闭 | path find 返回真实 endpoint keys，port-info 验证方向/完整区间；local→cross→local 保持正确，纯查询不改 draft，矛盾 scope flag 拒绝且保图。 |
| Q10 | 已关闭 | 显式 binary 用于 start/status/cmd/stop；非法路径在 Provider 启动前失败，Node fallback 仍通过。 |
| D01 | 已关闭 | 精确支持 `$add/$and/$or/$xor/$reduce_xor/$mux/$adff`，校验参数/宽度/符号及控制证据；组合依赖与顺序边界分开，未知/冲突保守降级，不泛化所有 `$` 类型。相关语义测试 50/50，真实 D5 两分支 SVG/Canvas 通过。 |
| D02 | 已关闭 | 避免已有直接区间证据时急建全图信号索引，模糊/窄区间保留权威 fallback；冷成本 32.4–70.6→3.94–15.58 ms，六组差分等价。原 50 ms 门槛未放宽，全套测试无失败。 |

持久入口：[原始 Tcl helper](../../examples/yosys_adapter/qa_scenario/run_qa_commands.tcl)、[生命周期负向测试](../../tests/e2e/yosys_qa_helpers_e2e.py)、[在线大图清理测试](../../tests/e2e/yosys_qa_helpers_large_e2e.mjs)、[真实场景测试](../../tests/e2e/yosys_qa_scenario_e2e.mjs)、[真实交互 workflow](../../tests/e2e/yosys_workflow_regressions_e2e.mjs)、[历史与双页测试](../../tests/e2e/yosys_qa_history_pages_e2e.mjs)、[read 衍生对象 GUI 测试](../../tests/e2e/yosys_qa_read_selection_e2e.mjs)。前端入口为 `npm run test:yosys-qa-scenario` / `npm run test:yosys-workflows`；可选测试需提供 Yosys/Playwright，不能把缺依赖后的 skip 当本轮 PASS 证据。

### 8.3 原场景、补验与 14 项核查

| 补验项 | 状态 | 证据与实测 |
| --- | --- | --- |
| G01 | PASS | `gates/scenario_complete.log`：指定特化模块 raw 3407，Whole 逻辑 7005 nodes/9602 edges；实际可见物理 6881 nodes/29837 items，自动 Canvas、mount children=1；Search-first 正常，Focused Bits 438/Buses 60，trace maxNodes=512、36 cells+6 ports、未截断。source cell+port 预算与显示节点数分别核对。 |
| G02 | PASS | `identity_alias/browser/revision_replay_acceptance.json`：真实点击后事件 3/4 按 Last-Event-ID 重放，Tcl 回调无重复。断线期间保留审计订阅者维持捕获；零订阅不捕获是现行契约，未伪称支持离线零订阅录制。 |
| G03 | PASS | `baseline_checks/dc_runs/yosys_workflow_regressions/timing-34aUgi/acceptance.json`：先断言实际 canonical path pin 有时序，再检查徽标/颜色/描边/字号和独立 SVG；Compare A 8-bit path/-0.420 SVG 不改变 B draft/+0.080 timing。 |
| G04 | PASS | `baseline_checks/dc_runs/yosys_workflow_regressions/regressions-pDinqX/acceptance.json`：同长度/同名称但源指纹不同的 Golden 被拒绝，原图/选区/视口保留，详情与 JSONL 有结构化失败；同轮验证 v5 模块/occurrence、bits 模式与 8-start/8-end path 正向恢复。Golden 无 camera 字段，加载后的相机等于显式 Fit、不同于保存前 pan/zoom，符合既有契约。 |
| G05 | PASS | `identity_alias/browser/scalar_bus_acceptance.json`、`navigation_compare/evidence/green_results.json`：tap 交叉位序以原 Yosys bits 验证，标量 qualified UI key 与 source reference 独立，参数 pin/GUI→SSE→Tcl→Yosys select/stat 通过。 |
| G06 | PASS | `gates/scenario_complete.log`、`history_pages_acceptance.json`：0.15/0.4/1 缩放分别 overview/middle/full，Canvas children 恒 1，点击/完整独立 SVG 有效；长名无溢出，SVG↔Canvas↔SVG 选区相同、CSS 中心误差 <0.001 px。 |
| G07 | PASS | `baseline_checks/dc_runs/yosys_workflow_regressions/regressions-sOmWzT/acceptance.json`：真实 clk 线段 d/length 在隐藏后消失，Ctrl+Z 几何精确恢复；Inspector 连接事实不变。 |
| G08 | PASS | `gates/native_complete.log`、`selection_final.log`、`protocol_final.log`：隔离 native 构建成功，WorkbenchEvents ctest 1/1；Node/Python/native selection 3/3，remote protocol 60/60。 |

| 原 14 项清单 | 状态 | 关闭证据 |
| --- | --- | --- |
| #1 旧选区、#8 历史、#14 双页 | PASS | `history_pages_acceptance.json`：通知保留 rev2 展示，Refresh 至 rev4 后删除对象不再存在、selection 清空、旧 history 清空且 Alt 安全无操作；命令定向 p2 和真实 p1 点击互不串页，pageId/side 正确。 |
| #2 参数/转义名、#3 Compare 历史身份、#4 Single side | PASS | `identity_alias/browser/revision_replay_acceptance.json`、`identity_alias/browser/compare_exit_acceptance.json`、`identity_alias/browser/scalar_acceptance.json`、`identity_alias/browser/scalar_bus_acceptance.json` 与导航证据；旧 A 同名拒绝、当前 B 成功；实际 compare exit→Single 点击后 SSE/Tcl side 均 null、documentRevision/sourceRevision 均 6。 |
| #5 匿名长名、#9 renderer 切换 | PASS | B08 的失败/通过截图与 `history_pages_acceptance.json`、大图场景；实际 bbox 和选区/视口均验证。 |
| #6 busy 恢复 | PASS | 真实 busy workflow 的按钮/保图/重试、单 warning。 |
| #7 read 衍生对象 | PASS | `read_selection/acceptance.json`、`live_selection_audit.jsonl`：current read rev1 实际点击 `u_left` 下 WIDTH=4 参数模块的衍生 `$add`，经真实 SSE/Tcl 到 owner 返回 OBJECT_NOT_FOUND；只读 select-list 审计前后均 `adapter_top/u_left`，随后 u_small stat=1、pageErrors=[]。恰一 scoped warning 含原 stack；state/进程无残留，`gates/read_selection_complete.log` 为 1/1。 |
| #10 Focused/Buses/Bits | PASS | G01/B07；保留源预算和必要端口事实，既有 Partial/截断诊断测试通过，不以未截断样例冒充截断覆盖。 |
| #11 加载时序保现场、#12 path+timing | PASS | 原 D1–D3、D7 helper 与 G03；scope/roots/camera/draft 不被导入或 metric 切换重置。 |
| #13 WNS Shell 定位 | PASS | 原 D3 使用真实 occurrence/对象并显式 selection，远程命令失败保图与导航规则回归通过；不再依赖旧选区。 |

Stage0–5 使用原 helper 与真实 Yosys 六阶段推进；层次/chooser/黑盒/Compare 联动由导航 5/5 覆盖，写锁/取消/退出由生命周期 7/7 和在线大图 1/1 覆盖。D1–D9 对应时序三 workflow lane、大图、Golden、历史双页证据。**Yosys 0.53 本身没有 STA**：before/after 为用户报告夹具，Stale timing 用版本化 Mock Provider 的既有 `test:live-provider` 九阶段补充验收；其日志为 `gates/live_provider_complete.log`，未将 Mock 冒充真实 Yosys STA 或大图证据。

### 8.4 最终全量门禁与复现信息

修复执行目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/qa_bugfix_20261212_01`，Node 24.16、Yosys 0.53、Chrome/Playwright，默认 layout provider=`native-layered`（AnchorLayered）。验收时的基线 HEAD 为 `b00fcaa266bad2af04ad01e8fa79ef338bfea0c6`，测试使用了该基线加本轮修复的工作区快照。最终 `core_sha256_manifest.json` 核对 587 个前端/宿主/Provider/夹具/驱动文件，远程与本机字节 SHA-256 差异为 0。Linux 启动入口权限为 755。并行 C++ plugin 与其它计划的改动未并入本轮。

| 门禁 | 最终结果 | 本机证据（同前缀） |
| --- | --- | --- |
| `npm run test:brief` | 3559 total，3558 PASS、0 FAIL、1 SKIP；skip 为 Linux 下 Darwin 专用 lsof 检查 | `gates/unit_complete.log` |
| `npm run test:architecture` | 553 modules、1528 edges，unresolved/boundaryViolations/cycles 均 0 | `gates/architecture_complete.log` |
| full-node mapped | 47 个唯一夹具均有原门槛 PASS 证据、0 几何违规；**最终整轮为 46 PASS+1 timeout，隔离复跑该 1 例 PASS**，不能表述为单轮 47/47 | `gates/mapped_complete.log`、`gates/mapped_dp020_retry.log` |
| `npm run benchmark` | 默认 provider，1024/4096/8192 三轮中位 layout 为 640.8/3750.5/10777.2 ms，pipeline 882.6/4599.4/12585.5 ms；全部 routed violations=0 | `gates/benchmark_complete.log` |
| native / remote protocol | native 构建、ctest 1/1，三宿主 selection 3/3，protocol 60/60 | `gates/native_complete.log`、`native_final.log`、`selection_final.log`、`protocol_final.log` |
| 真实 Yosys 浏览器场景 | 场景 2/2、workflow 3/3、导航/Compare 5/5、历史双页全部 PASS；补录 Golden 正/负向 regressions 1/1、Compare→Single adapter 2/2、read 衍生对象 1/1 均通过；各接受记录 pageErrors=[] | `gates/scenario_complete.log`、`baseline_checks/summary.json`、`navigation_compare/evidence/green_results.json`、`history_pages_acceptance.json`、`gates/compare_exit_complete.log`、`gates/read_selection_complete.log` |
| Windows 离线发布 | `npm run release:windows -- -SkipTests -PackageSuffix qa-bugfix-20261212` 成功，构建与内置 smoke 完成；单测已在远端单独跑完整套件。ELK license/EXE/新增 profile/宿主文件均入包，包内 555 个前端文件与当前源字节一致 | `windows_release_complete.log`、`windows_release_contents.json` |
| 资源/文档 | 当前任务远程进程与本机发布进程均无残留；source hash 无差异，文档链接/锚点、UTF-8 无 BOM、diff 空白检查通过 | `process_cleanup.json`、`core_sha256_manifest.json`、`documentation_checks.json` |

mapped 的 `dp_020` 首次在 validate 阶段累计 45178 ms 触发既有 45000 ms 超时；未修改 fixture/provider/门槛，原 harness 以同字节夹具隔离复跑，41096 ms、violations=0。共享服务器当时负载约 99–108/96 CPUs，记录此环境事实，不将其直接认定为唯一根因。保留首轮非零退出记录；没有放宽超时、路由规则、重试次数或删减验收样例。

Windows 发布使用本机 CPython/.NET，验证范围为构建、内置 smoke 与包内容核对。完整 GUI 场景在 Linux 上执行。离线包 `dist/NetlistGraphBuilder-v1.9.1-win-x64-qa-bugfix-20261212.zip` 的 SHA-256 为 `7c5c40ac27b0ea73c2d7585b95f9f69d6800ebe15a00a892febed32674f77da8`。发布包、远端大图、构建目录和大型日志均不纳入提交。
