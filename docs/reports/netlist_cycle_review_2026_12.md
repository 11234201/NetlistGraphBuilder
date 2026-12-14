# 网表反馈结构的显示、路径与内存回归

2026-12-14，针对 1.10.0 和首轮 Whole 修复 `cdbdfc88`。使用合成案例，未取得报错工程的原始网表。

## 故障定位

浏览器报错中的对象名决定传输方向。共享时钟和总线扇出会让很多物理线段重复携带长逻辑边 ID。即使连接数有限，单次结构化克隆也可能需要很大的连续序列化缓冲区。JavaScript 能表示循环引用，单凭 Q→D 边无法判定错误原因。

| 现象 | 独立复现 | 处理 |
| --- | --- | --- |
| `DedicatedWorkerGlobalScope.postMessage` 在 Whole 返回时内存不足 | 88 组 64 位寄存器，共享时钟，长实例名，原 1.10.0 失败 | 首轮修复让大回复直接分批，小回复克隆失败后分批重试 |
| `Worker.postMessage` 在 Whole 成功后内存不足 | 首轮修复下，同一图在 Adjust 上传时连续两次克隆失败，空位置覆盖即可复现 | 已布线图的 Adjust 和实时 Timing 请求逐批确认。收齐前不计算，失败保留已提交视图。Timing 徽标选项在发送开始时捕获 |
| Bus 下报 `foreign-wire-overlap` | `assign y={y[6:0],y[7]^y[0]};`，或无环的 `assign y={8{a}}; assign z=~a;` | 同一物理信号重复接入目标位时保留各支路，Join 保留位序。正常连续总线仍可合并 |
| 无关 assign 链也停止简化 | 两个互相赋值的网和一条独立长链 | 逐位迭代分类。保留环和依赖环的链，其他可解析链独立简化。只统计环内赋值，日志合并为一次 `alias-cycle` 诊断 |
| 大逻辑锥出现 `RangeError` | 150,000 节点首尾相接，查询整个扇出锥 | 按广度优先队列的最后一个深度读最大值，避免把所有深度展开成函数实参 |
| 结果看似不完整 | 跨层组合环路径被记作超预算，重收敛分析还会丢弃环的全部后继 | 纯环路径标为 `show-path.partial`。重收敛索引只排除强连通分量中的环内节点和相连边，保留环外可证明的分叉与汇合 |

## 常见结构的判定

- **时序反馈**。寄存器自保持、带使能的反馈选择器、两寄存器互馈和反馈移位寄存器都有结构回路。综合器可以把使能选择器并入触发器，见 [Yosys opt_dff](https://yosyshq.readthedocs.io/projects/yosys/en/0.24/cmd/opt_dff.html)。Whole 保留物理连接。当前层 Show Path 查询结构连通性，可以经过寄存器。重收敛分析在时序边界停止，允许从 Q 重新出发。
- **总线表面自引用**。逐位展开 `y={y[6:0],a}` 后，依赖最终来自 a。若最低位改为 `y[7]^y[0]`，依赖回到相同的位。只比较总线名称会混淆两者。参见 [Verilator UNOPTFLAT 对按信号与按位依赖的讨论](https://verilator.org/guide/latest/warnings.html#cmdoption-arg-UNOPTFLAT)。
- **组合逻辑环与驱动异常**。反相器自环、互相驱动的门、混合时序和组合反馈要按实际连接判断。强连通分量可以找出组合回路。多驱动、悬空和纯别名环还需要单独核对来源，参见 [Yosys scc](https://yosyshq.readthedocs.io/projects/yosys/en/v0.52/cmd/scc.html) 和 [Yosys check](https://yosyshq.readthedocs.io/projects/yosys/en/v0.50/cmd/check.html)。黑盒不提供可验证的功能依赖时，跨层查询继续保留边界。
- **锁存器与层次递归**。锁存器的透明阶段需要独立的时序语义，[Vivado Check Timing](https://docs.amd.com/r/2026.1-English/ug906-vivado-design-analysis/Check-Timing-Section?contentId=U9H~MuOPB~3Mwg27SetnVA) 分开报告逻辑环和锁存器环。样例中的 `always @* if (en) q <= d;` 在当前 RTL 子集保留为带告警的边界。模块递归实例化按层次访问约束停止。画布可显示不代表电路可综合、可收敛或满足时序。

## 可复核证据

[十个最小模块](../../tests/fixtures/multibit/cycle_families.v) 可分别作为本项目输入，也可交给 Yosys 0.53。

```sh
yosys -Q -T -p 'read_verilog tests/fixtures/multibit/cycle_families.v; proc; scc; check -force-detailed-loop-check; stat'
```

| 模块 | 此命令在 proc 后发现的组合强连通分量 |
| --- | --- |
| register、enabled、ring、latch、shift | 均为 0 |
| feedback、mutual、mixed | 各 1 |
| self、alias_loop | 均为 0，check 报无驱动。该流程已简化原始连接，查看器仍须保留源图自环 |

- 两种连接模式下的 20 次 Whole Worker 计算均完成布线并通过几何校验。另测 Focused、Compare、老 Session 和 Golden 恢复、跨层 Show Path 以及重收敛详情。
- Chromium 的 5,632 寄存器案例在 Whole 与 Adjust 前后均保留 11,317 个显示节点、16,667 条边和 7,004 条物理布线。反向大图验证使用空覆盖以隔离传输。实际拖动取消、移动失败、重试、日志详情和 JSONL 使用小图另测。大图 Timing 使用相同传输代码，验证了实际小图和分片快照，未用该大图做完整 Timing 导入。
- 单次 Node 探针中，6,000 级独立链加二节点别名环的规范化从约 1,863 ms 降至约 11 ms。回归断言检查前驱读取次数和共享索引规模，不依赖机器速度。12,000 级逐级扇出的链只保存 11,999 个父引用，避免为每个负载复制全部上游 ID。
- 分批传输仍需在接收端容纳完整工作区。任意大图的内存上限、布线可行性和浏览器进程存活均无保证。另有一个既有现象，显式 ELK 对无环的重复标量负载关闭 Hub 后，倒序输入节点会改变坐标，拓扑和几何校验均保持正常。本次未修改 ELK 排序。

## 测试入口

```sh
node --test tests/unit/cycle_*.test.js tests/unit/worker_reply_chunks.test.js tests/unit/workspace_compute_worker.test.js
node tests/e2e/netlist_cycle_e2e.mjs
node tests/e2e/workspace_response_transfer_e2e.mjs
node tests/e2e/workspace_response_transfer_e2e.mjs --large
node tests/e2e/workspace_response_transfer_e2e.mjs --large-adjust
node tests/e2e/debug_editing_e2e.mjs
node tests/e2e/netlist_reconvergence_e2e.mjs
```

大图用例在有足够内存的独立浏览器进程运行。常规验收仍需单元测试、布局确定性和夹具校验、完整 mapped 矩阵、架构检查及基准测试。
