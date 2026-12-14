# AnchorLayered 百万门第三轮实测与检视记录

[执行路线](../plans/anchor_layered_1m_round3_execution_2026_12.md) · [F1 对照](anchor_layered_1m_p2_execution_2026_12.md#f1-最终集成验收)

## M0　基线与诊断时间线

远端根目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/layout_r3_da3b383e_F3o3hNqF/`。路径均相对此目录。只读复用 F1 和首轮输入，未传入当前工作区的并行产品修改。Node 24.16.0，V8 13.6.233.17-node.49，Yosys 0.53，Linux 6.2.0-32-generic，映射上限 65,530。启动时可用 234 GiB。

- `base/` 从 F1 快照独立复制。将 `src/` 与顶层 `tools/*.mjs` 的 Git blob ID 和相对路径按路径排序，每行以单空格分隔、LF 结尾，非 JS/MJS 文本先统一 LF。708 项总 SHA-256 为 `998627152785ed2e905db7bebbbd830e22645a9667e2a065f89d540640b323a5`，与 `db29d7de`、`da3b383e` 一致。
- 在 `base/` 执行 F1 的 `python3 dc_runs/suite.py verify` 和 `python3 dc_runs/check_suite.py base`。首轮两份输入各 11/11，固定 483 定义和两模式 1,484 项输出的摘要与[旧基线](../plans/anchor_layered_1m_p2_execution_2026_12.md#已核对的基线摘要)一致。百万门和 47 图回归 manifest 的摘要分别以 `e319d4b9`、`0b800592` 开头。证据见 `base/dc_runs/{host,verify,coverage}.log`。

### 两轮检视与修复

1. 在 [P5 探针](../../tools/anchor_1m_routing.mjs)中拆开前验内部、端点、边界构造与第一条边界返回。只在调用所属计时器有效时采集，构造边界按 2 的幂及末项报告，`step=boundary` 才表示该边界已布线。校验未过、取消、回调失败和冻结失败保留已完成前缀，不发布完整阶段。第一轮专项 40/40。首次全套测试暴露刚启动的子进程 RSS 读数可能为零，修正为允许初始零值且要求后续正采样。
2. [专项入口](../../tools/profile_anchor_1m.mjs)的 `--timeline` 与 `--plain` 互斥。时间线关联父进程最后收到的阶段，不推测未返回的进度。分开记录子进程采样、编码与管道写入、父进程 procfs 读取及同步追加文件的耗时。后两种读取的时间区间不能当成同一瞬时值。持续写盘失败保留首个异常。修复注入测试的 CLI 参数传递，并核对跨模块重置、旧进度隔离、错误堆栈和 cause。

在 256 个独立三点分量上，开启时间线后，逐次采集造成 7,866 条阶段事件、父进程追加约 211 ms。只汇总第 3 个起的小分量进出事件后，阶段事件降至 255 条，追加约 14 ms。独立复算 7,620 条被汇总事件的顺序摘要一致。无探针、逐次时间线和汇总时间线的最终指纹一致。这里仅报告诊断开销。常规带探针模式仍保留逐项记录。见 `m0_review/dc_runs/small-*.jsonl` 和 `compare.log`。

`m0_review/` 执行 `node --test tests/unit/anchor_1m_*.test.js` 42/42，`npm test` 4,044 通过、1 跳过，`npm run test:architecture` 检查 617 模块、1,771 依赖，`npm run test:docs` 通过。见 `dc_runs/round2d.log`、`final.log`。仅离线诊断、测试和文档改变。

### BHT 进度

在 `m0/` 对 `extbht.json` 的 `bp_fe_bht_bht_idx_width_p9` 逐阶段单独运行 `--timeline --timeoutMs 620000`。该快照已包含最终 P5 计时点，尚未加父进程开销合计和小分量汇总。mapped、coarse 进程各用 40.55、111.01 s，输出与 F1 的两种模式逐项一致。见 `m0/dc_runs/*.bht.jsonl`。诊断与常规验证存在并发，不用这些时间计算提速。

proc 的 P3 用 173.204 s，合并、端口与自环分别用 49.601、16.072、25.024 s，P4 用 201.996 s。进程在 551.833 s 进入 P5，590.203 s 完成前验，606.679 s 完成端点索引，619.934 s 完成分组。超时前最后一次报告已构造 8/543 条边界，没有收到第一条布线完成记录。监督器在 620.954 s 记录超时与 SIGKILL，峰值 14,597.02 MiB。见 `m0_review/dc_runs/bht_complete.log`。这次分组结束时只余约 66 ms，无法据此估算首条边界布线成本。L7 优先复查前验、端点和分组。

## K0　单表容量与展开工作量

M1 的自然组完成后，在两个诊断组之间串行跑容量实验。M1 的进程内对照仍在运行时，先完成不依赖其结论的 K0。下述结果只针对 M0 的 Node/V8 版本。**X2 提前。** coarse 的展开后校验必需的键数已超过单表实测容量。F1 中途分配失败发生在更早的生成阶段，两者分开处理。

### 两轮检视与修复

1. 用 [独立监督进程](../../tools/anchor_1m_capacity.mjs)逐档插入，检查每个键的读回结果、有效偏移和末槽。给小表注入第 4 键失败，保留原始 stack、cause、已完成数以及采样失败信息。修正分配、错误读回、日志和插入异常的分类。只有插入阶段收到对应类型的容量 RangeError 才计入单表上限。首轮专项 4/4。
2. 按实际尺寸和边界两侧分别重跑，独立从进程信号、最后检查点、退出结果与错误详情复算。补上检查点单调性、单元素哨兵和 CLI 任务标识校验。修订后再跑 Map 两侧，两次结果与首版逐字段一致。末条采样后发生的原生崩溃不推断失败键。

`k0/dc_runs/demand.py` 调用 `node tools/anchor_1m_capacity.mjs --kind map --entries 27631548` 等。每个表独立分配 4,096 MiB 老生代、6,144 MiB RSS 和 180 s。Map、Set 用整数，IdMap 用唯一短串，WeakMap 保留全部对象键。峰值包含进程开销。证据为 `k0/dc_runs/{round1,round2}.log` 和 `{capacity,boundary}/*.json`。

| 表 | 确认读回的条目数 | 首个容量异常键序号 | 请求 27,631,548 时峰值 MiB | 结果 |
| --- | ---: | ---: | ---: | --- |
| Map | 16,777,216 | 16,777,217 | 895.94 | 15,009,505 和 16,070,342 两档也通过 |
| Set | 16,777,216 | 16,777,217 | 536.10 | RangeError |
| IdMap | 16,777,216 | 16,777,217 | 1,264.40 | 主表 RangeError |
| Uint32Array | 27,631,548 | 未达到 | 159.75 | 含额外 0 槽 |
| WeakMap | 未完成读回 | 未知 | 2,162.10 | 最后插入检查点 16,777,216，V8 堆分配失败 SIGABRT |

### 规模与余量

以 N 点、P 端口、E 段、L 层计。[扫层](../../src/layout/anchor_layered/sweep_index.js)使用 N+1 个节点偏移和两组 P+1 个邻接偏移，末值为 P 和 E。[交叉计数](../../src/layout/anchor_layered/crossing_counter.js)使用 E+1 个并查集槽，以 0 为哨兵。含层内边时，计入重心和最终位置，一次 P3 基本路径的类型数组累计申请 `33N + 48P + 36E + 32 + 24L` 字节，含 Fenwick 的 `16P + 24L` 字节。不含 JS 记录、排序副本、Map、验证与 GC。累计量不能当作 RSS。P2 预测沿用 F1，两个 flat 的 P 仅计虚点，层宽只报由总量和层数推得的下界，实际最大宽度待展开取样。

| 分量 | N / E | P | 链 / L | 最大层宽下界 | 类型数组 MiB | 其中 Fenwick MiB |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| mapped | 3,913,338 / 5,146,262 | ≥5,459,478 | 2,416,523 / 133 | 29,424 | ≥549.759 | ≥83.308 |
| netcard | 4,547,017 / 5,451,240 | 10,657,266 | 1,933,885 / 90 | 50,523 | 818.107 | 162.619 |
| coarse | 15,009,505 / 16,070,342 | ≥27,631,548 | 2,254,568 / 567 | 26,472 | ≥2,288.984 | ≥421.637 |

coarse 的虚点数 D 为 13,815,774。首次全端口表出现在展开后验的 ProperIndex，随后有扫层端口表、合并前后验和后续校验。合并 M 次最多涉及 2M 个替换端口，仍有至少 2(D−M) 个虚点端口进入自环、BK、P5 和逻辑恢复。连通集的父槽和秩需要 5P 字节。直接外部输入另有 WeakMap 快照。单个边界、单层与层内端口数需另测，不能用全图键数断言其溢出。上述已知计数在 Uint32 内，仍须在页边界核对偏移。

F1 进程展开到 2,910,375 段时的对照如下。堆变化为相对展开入口的净差，包含期间回收。最后一列为对应时刻的进程历史峰值，不能充当展开的独占成本。mapped 和 coarse 没有测到排序、复验与冻结后的余量。

| 分量 | 已完成链 | 当前点 | 入口堆 MiB | 堆净增 MiB | 当前 RSS MiB | 历史峰值 MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| mapped | 1,376,965 | 2,717,008 | 14,923.94 | 4,838.40 | 20,761.41 | 21,757.24 |
| netcard | 1,183,036 | 2,757,000 | 7,895.65 | 4,000.22 | 12,490.43 | 12,490.43 |
| coarse | 234,078 | 3,870,028 | 14,243.81 | 5,727.26 | 20,866.86 | 20,866.86 |

复核见 `k0_review/dc_runs/numbers.py`、`numbers.log` 和 `map_*.json`。在 `k0_review/` 执行 `node --test tests/unit/anchor_1m_*.test.js` 46/46，`npm test` 4,048 通过、1 跳过，架构检查 617 模块、1,771 依赖，文档链接检查通过。见 `dc_runs/focus.log`、`all.log`。无产品改动。

## 合入其他分支后的对照

本地 `master` 在 `01119960` 合入 `fix/whole-worker-transfer` 至 `e669a12f`，`34e9206f` 补入 Shell 任务书和验收记录。合并树与 Git 独立计算一致。原工作区 67 个改动文件在合并前后逐文件 SHA-256 相同。没有纳入工作区中的信号检查器增量。后续按同一提交对照，单列 MUX 推断 `cce09195` 和 Worker 合入带来的差异，特别是 Bus 投影从 v11 到 v12 的变化。

`merged/` 用 F1 归档叠加 `git diff --name-only da3b383e 01119960` 对应的 63 个提交版文件和两份 Shell 文档。Worker、环路、Bus 和算子专项 140/140，`npm test` 4,081 通过、1 跳过，架构检查 618 模块、1,774 依赖，文档通过。见 `dc_runs/merge_test.log` 和 `all.log`。

## B0　定位 Bus 投影

### 两轮检视与修复

1. [离线载入钩子](../../tools/anchor_1m_projection.mjs)只给全图时间线加进度。用下一项开始前的计数表示已完成前缀，使提前跳过的标量、空区间和整段分支都计数。只传整数，不延长索引或输入的引用。对调节点和边顺序、代理记录读取、抛错 getter 和小阈值差分，核对首异常及 cause、失败后无完成标记、重跑恢复、缺失与歧义锚点。
2. 补充从真实多位 MUX 文件进入子进程的测试。全图时间线与普通探针、无探针保持同一结果，模块时间线也不发布内部进度。复查原图由 `prepareInput` 保存到投影结束以判断真实负载，显示图与原图同时可达。原图映射、别名和 lane 表由投影使用，分桶后连续段保留用途限于重叠拆分。诊断不缓存图，也不凭作用域推断回收。合并前后各执行专项 156/156，含 `anchor_1m_*`、`multibit_bus*`、`multibit_compound_budget` 和 `netlist_stage_semantics`。两版 `npm test` 分别 4,052 和 4,085 通过，各 1 跳过，架构及文档通过。见 `b0/`、`b0_master/` 的 `dc_runs/{focus,all}.log`。

### flat_proc 的共同前缀

M1 在 F1 运行时代码上做两次 64 MiB 连续区对照。原图 1,798,077 点 / 3,362,422 边，工作区变换后 1,822,573 点 / 3,386,918 边。下表给出第一次的进程堆采样，包含尚未回收的临时分配。原始记录为 `m1/dc_runs/pressure/flat_proc_{0,3}_2.jsonl`。

| 最后已完成的工作 | 规模 | heapUsed 约 MiB |
| --- | --- | ---: |
| 进入投影 | 原图和显示图可达 | 16,045 |
| 合并端子 | 主端口映射 0，lane 416,155，别名 383,732 | 16,319 |
| 分桶 | 707,446 桶，2,673,684 条标量 | 17,014 |
| 连续段 | 3,386,918 边，多边合并 0 | 17,372 |
| 重叠检查宽度表 | 1,822,573 节点 | 18,085 |
| 真实驱动分组 | 1,341,196 组，直接载波 0 | 18,467 |
| 重叠检查结束 | 区间组 10,882，替换 0 | 18,550 |
| 适配器宽度表 | 1,822,573 节点 | 18,973 |
| 最后采样 | 200,000 边，输入 190,552 组 / 输出 124,269 组 | 19,066 |

两次都在同一采样之后以 `std::bad_alloc` 退出，没收到适配器分组结束，不能据此断定精确的失败边序号。Split、Join 和反向索引尚未测到。B1 优先验证分开构造输出和输入索引以及宽度表的实际需求，先按合入后的 v12 补对照。

## M1　进程内映射对照

**结论**　proc 和 mapped 的分配失败都得到映射压力实验支持。未调整共享内核，未执行升高上限再恢复的 B 组，因此没有把它写成已确认的唯一根因。coarse、netcard 的证据仍不足。无探针和诊断分开解释。下表均用 F1 产品版本 `db29d7de`，上限仍为 65,530，十次进程的 maps 采样最大值均为 65,532。

| 输入 | 模式与新增映射数 | 进程 s | RSS 峰值 MiB | 最后收到的进度 | 退出诊断 |
| --- | --- | ---: | ---: | --- | --- |
| proc | A 原版无探针 | 180.306 | 19,839.39 | 未测 | SIGABRT，bad_alloc |
| proc | D 时间线 +2 | 191.358 | 19,813.18 | 适配器分组 200,000 边 | SIGABRT，bad_alloc |
| proc | D +8,192 | 173.554 | 17,176.62 | 分桶 488,281 边 | SIGABRT，bad_alloc |
| proc | D +4,096 | 167.616 | 18,423.60 | 707,446 个桶转成连续段 | SIGABRT，bad_alloc |
| proc | D 恢复 +2 | 174.540 | 19,830.60 | 适配器分组 200,000 边 | SIGABRT，bad_alloc |
| mapped | A 原版无探针 | 656.994 | 22,001.53 | 未测 | SIGTRAP，Worklist::Segment::Create |
| mapped | D 时间线 +2 | 649.336 | 21,082.30 | 展开 3,637,968 段 | SIGABRT，NewSpace::EnsureCurrentCapacity |
| mapped | D +4,096 | 316.008 | 20,100.51 | 进入 componentView | SIGABRT，bad_alloc |
| mapped | D +8,192 | 227.818 | 17,959.36 | 进入 createCanonicalGraph | SIGTRAP，Worklist::Segment::Create |
| mapped | D 恢复 +2 | 642.856 | 21,044.68 | 展开 3,637,968 段 | SIGABRT，NewSpace::EnsureCurrentCapacity |

### 两轮检视与修复

1. A 在 `base/` 按原 `--plain` 运行。D 用 `m1/dc_runs/comparison.py pressure flat_proc flat_mapped` 调起 `--timeline`。确认预加载只作用于本次诊断子进程。用等长的 64 MiB 未触页区域，半数页只读，半数不可访问。分别切成 2、4,096、8,192 个区域。先在小输入测实际增量，补 PID 和基础限额核对，区分新增数和相对连续区多出的 4,094 / 8,190。8 次实测增量均与请求一致。预加载前后各次 VmSize 同增 131,092 KiB、RSS 同增 1,536 KiB，含加载器与辅助分配，不能只按保留区大小推断。
2. 另用 `m1/dc_runs/audit.py` 和 `audit2.py` 重算时序、进程峰值、退出码、配置、cgroup、错误分类和进度。阶段、分量、点段数及投影和展开计数均按前缀逐项一致。proc 四次分别收到 148、49、70、148 条，mapped 为 285、227、221、285 条。撤去压力后 mapped 两次都在 3,186,649 点、1,634,918 条完整链后失去进度。GC 回调每次 1,324 至 3,169 条，计数连续，未到 4,096 上限。控制组耗时有波动，结论只比较进度。

进入投影时，proc 四次 RSS 在 16,711.7 至 16,830.0 MiB，mapped 在 13,815.2 至 13,839.8 MiB。其后首个父进程采样的 maps 分别为 56,521 / 65,107 / 60,729 / 56,632 和 46,395 / 50,543 / 54,639 / 46,467。采样比阶段事件晚 0.18 至 1.05 s。没有触发监督器 RSS 或超时，D 的地址和数据段限额不限，所在 cgroup 各级没有 OOM 或 kill 计数增长。没有跟踪失败系统调用，表中的诊断来自 stderr。自然组和 D 的探针不同，不能直接比较两组用时或进度。普通回归有并发，未用作性能计时。

原始 A 见 `base/dc_runs/natural/`，D 见 `m1/dc_runs/pressure/`、`pressure.log` 和 `audit*.log`。仅远端辅助文件 `ReserveMaps.cpp`、`reserve.node`、`preload.cjs`，未引入产品依赖。B0 探针的专项和全套验证见上节。合入后的 `merged/dc_runs/mapped.log` 已通过默认 native-layered 严格 47/47 与 141 输入 × 两模式 282/282，原限时 45,000 ms。环路和 Worker 分块传输的 Chromium 测试均通过，见 `merged/dc_runs/browser.log`。

## X2　消除端口表容量限制

以合入后的 `34e9206f` 为产品对照，加入 B0 工具后运行时不变。K0 确认容量风险早于 P3，按计划优先处理。专项分两轮在 `x2/` 和 `x2_review/` 隔离执行。

1. 端口表按插入次序分成连续页，每页至多 2²³ 条。私有小表继续使用 Map，首次长键转入 IdMap。后页精确比较所有命中的完整键，更新留在原页，每页只保留自己的后缀提示。只供追加和更新，前缀失配或删除尾项时重建。偏移到 Uint32 边界后拒绝继续添加，保留原始错误与计数。展开校验、扫层、虚点合并、BK、P5、层对齐和恢复都接入。自环不再对全图端口做 flatMap。已冻结数据只为存在环的节点记录旁路端口，动态重放保守分页。无环图仍按序读取端点以保留原错误。首轮专项 272/272，追加的独立整管线差分 1/1。
2. 用每页一个端口的独立进程对照未经注入的整管线，逐项检查冻结快照、物理锚、重排、合并、取消、异常后的重建、两个分量和最终恢复。160,000 点单层复现 `Maximum call stack size exceeded`。改为逐点、逐坐标累积极值，补空边、符号零、非有限值与大扇出测试。跨页时用已知长度一次分配校验序列。第二轮含确定性及夹具专项 275/275，`npm test` 4,100 通过、1 跳过，架构检查 619 模块、1,781 依赖，文档通过。

`node dc_runs/port_stress.mjs` 以 6,144 MiB 老生代、8,000 MiB RSS 和 360 s 在独立进程实测。生成 27,631,548 个不同字符串，在各页交界处混用同后缀超长键，逐项插入、读回、核对顺序、重建并验证相同前缀复用。两版均成功。第一轮发布有序键序列时，堆用量从约 1,669 MiB 升至 2,623 MiB，进程峰值 2,760.65 MiB。第二轮发布后约 1,900 MiB，进程峰值 2,073.84 MiB。只说明该索引的容量与内存，未覆盖整张 coarse 图。显式要求原生 Map 的观察接口和独立外部输入的 WeakMap 快照仍有单表限制。

证据见 `x2/dc_runs/{round1,pipeline,wide,port_stress}.log` 和 `x2_review/dc_runs/{round2,all,port_stress}.log`。专项命令为 `node --test tests/unit/anchor_1m_*.test.js tests/unit/anchor_layered_*.test.js tests/unit/layout-determinism.test.js tests/unit/layout-fixtures.test.js`。Windows 打包依赖本机工具链，在 `dc_runs/r3-x2-1214/` 隔离导出 `e3f5e853` 和候选文件后执行 `npm run release:windows -- -PackageSuffix r3-x2-1214 -SkipTests`。独立启动、离线资源、ELK 许可和 11 个运行时文件核对通过。ZIP SHA-256 为 `416d4f7ebd1f4a513bc8d7fdfd928eb84580ed042277fef272bd9687bb27da54`。

### 合入后的配对检查

`merged` 与 `x2_review` 分别运行 `node tools/profile_anchor_layout.mjs --plain` 和 `npm run benchmark`。默认 native-layered，全图。47 例节点、边、物理线树和元数据共 188 个指纹完全一致。见两目录的 `dc_runs/strict47.json`、`benchmark.log` 和候选 `strict.log`。

| 96 核服务器高负载样本 | 合入基线 | X2 |
| --- | ---: | ---: |
| 47 例总布局时间 s | 599.980 | 545.383 |
| 47 例最慢布局 s | 64.849 | 53.534 |
| 47 例进程峰值 MiB | 1,003.03 | 1,119.29 |
| 1,024 单元布局中位 ms | 1,439.0 | 1,553.7 |
| 4,096 单元布局中位 ms | 8,233.3 | 6,880.8 |
| 8,192 单元布局中位 ms | 15,742.8 | 25,150.9 |

负载约 93 至 101，单对结果同时出现明显加速和变慢。此表不用于认定性能收益。X2 首次 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 严格组 45/47，dp_020、sop_014 分别在 45,286 和 45,319 ms 被原 45,000 ms 定时器停止。两例最后均在布局，未启动后续矩阵。随后用 `timeout 45s node tools/test-one-mapped-case.mjs <文件> --no-collapse --hard` 逐例交错核对，同一负载下合入基线和 X2 的四次复跑也都停在布局。见 `x2_review/dc_runs/{mapped,busy}.log` 和两版 `dc_runs/busy_*.err`。合入基线此前在低负载完成严格组和完整矩阵。

### 不改变配额的复测

同机负载读数仍高，但实测吞吐量恢复。候选单独复查时 dp_020 和 sop_014 严格布局耗时 30,231 和 22,861 ms，原图零违规。随后用未改动的同一份候选在 `x2_replay` 运行完整命令，严格 47/47，零违规、无回退，最大布局用时 28,682 ms。SOP 014 用时 18,589 ms。保留原始 45,000 ms 上限。

在完整矩阵期间用 `npm run benchmark` 追加基线 → X2 → X2 → 基线的交错复查，每次每档独立三轮取中位。下表单位为 ms。1,024 档两对方向不同，首次 8,192 档放慢未复现。负载有变动，未作为五对最终验收。

| 单元数 | 基线一 | X2 一 | X2 二 | 基线二 |
| ---: | ---: | ---: | ---: | ---: |
| 1,024 | 673.5 | 559.8 | 609.9 | 525.4 |
| 4,096 | 3,691.1 | 3,358.1 | 2,974.5 | 3,624.8 |
| 8,192 | 9,053.2 | 8,944.7 | 8,711.8 | 10,019.3 |

证据见 `x2_review/dc_runs/{after_load_*.log,abba.log}` 及两版 `dc_runs/load_bench{1,2}.log`。

同一次 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 完成 141 输入 × Bus/Bits 282/282。proc、coarse、mapped 各 94/94，最慢 dp_020 mapped Bus 38,502 ms，零硬违规。逐项核对默认 native-layered、严格布线、全图、禁回退和 45,000 ms 原限时。见 `x2_replay/dc_runs/{mapped.log,mapped.exit,netlist_stages_report.json}`。本节点消除已知单表容量问题，百万门全图覆盖仍待同版本复测。

## X1　分离转换索引、输入和展开的生命周期

1. 在同步转换函数内建立节点表和原生端口表，不再生成整图的 `[id, node]` 中间数组。对本地构造且拥有冻结端口的测量图，复用 getPort 在输出时按当时的节点、端点和方向读取投影。保留动态边顺序、别名、空端口与未知方向。外部对象仍按编码端口 ID 查表。在 `x1_probe/dc_runs/{initial,candidate}.log` 的十节点九边样本中，P2 时四个转换表或闭包的 WeakRef 从存活变为不可达，但原生输入、节点、边和端口仍存活。只把局部参数置空没有释放异步函数原始实参。
2. 让同步入口先封装请求，异步入口只取走其中的 input，规范化后清空本地引用。实现不改写调用方对象。复查发现自定义端口数组 map 或物种构造函数可能把可写记录带入本地快照，补充保守回退和 `missing-endpoint-port` 反例。覆盖晚读抛错、原始异常与原因、无效端点、取消、变序、观察及完整几何。小图中四个额外 WeakRef 均已不可达。阳性对照、测量图及物化节点仍存活，阴性对照消失。各版结果 SHA-256 为 `d33ffecf8c25ecc023251d9bc597c87bcd29531d8feec54b6d0fe4267c09478a`。见 `x1_review/dc_runs/focus_alive.log` 和 `x1_final/dc_runs/focus_alive.log`。仅离线诊断用 `node --expose-gc dc_runs/x1_proposal/lifetime_probe.mjs`，未向运行时或验收加入 GC。浏览器 Worker 消息的存活期未用此法测量。

`--timeline` 额外记录 P2 校验、原端点索引、建点段、排序、层表、全验和冻结。在原有跨度统计上用层区间差分预测展开后的最大层宽，生成层表后复核。仅记录计数和进度。常规 trace 保留原检查点。用 `x1_final/dc_runs/compare_prefix.py` 回放 F1 的三图，核对 48 个换基采样、3 个最终决策、62 个展开样本、5 个中途扫层样本和 1 个最终层序统计。M0 的三个 BHT 历史样本也通过旧成功指纹和共同采样检查。这一步仅校验脚本。

`x1_review/` 和 `x1_final/` 端口与生命周期专项分别 117/117 和 118/118。Windows 以 `b4db21c5`、X2 和本阶段候选在 `dc_runs/r3-x1-1214/` 隔离打包，使用 `npm run release:windows -- -PackageSuffix r3-x1-1214 -SkipTests`。本机启动、ZIP 校验、ELK 许可和 15 个运行时文件核对通过。ZIP SHA-256 为 `73bf755856223642be71880f68871cd40963d88ff16d9ef19c295737d5661b13`。

### 独立保留量和 BHT mapped

- 按 X2 → X1 → X1 → X2 独立进程重放 8,192 个缓冲器，P2 同一点诊断性回收。X2 的 heapUsed 为 55.594 和 55.568 MiB，X1 为 48.948 和 48.907 MiB。四次 SHA-256 均为 `1a15dc149cbea781ee5253b5403cf155b815fb6e1e997e8493464a58bddf26bd`。脚本和汇总见 `x1_final/dc_runs/{heap_probe.mjs,heap.log}`，原始数据见两版 `dc_runs/alt{1,2}.jsonl`。
- 同一 v12 的 `b0_master` 与 `x1_final` 按原 620 s、15,000 / 17,000 MiB 跑 `--timeline`。BHT mapped 6,436 点 / 16,841 边，23 层，预测及实测最大层宽 4,926，预测展开端口 78,507。两次产品复验成功，P2 决策、4 个展开样本、5 个扫层样本和最终排序统计都一致。峰值 RSS 分别 1,797.88 / 1,484.93 MiB，高负载单对不能认定收益。
- `x1_final/dc_runs/bht_mapped.log` 的直接历史 SHA 检查失败，CLI 自身成功。逐字段核对 `mapped.delta.log` 显示最早差异发生在构图，1,023 个 `operatorInfo.version` 从 4 变到 5，投影另有 `busProjection.version` 从 11 变到 12。合并基线、X1 和独立重放实际 SHA-256 同为 `74c33ff1fb8b57517295f163aa9f164d90498476316d703fc60454c976f290b1`。单改投影版本、检查命名版本均不足以解释差异。仅在独立指纹副本同时还原上述两个版本字段，精确复现 F1 的 `30b6e24950d74af69f5fcfbbedf755c4721c0155884c0050df55973334ab0407`。不修改产品图、历史文件或实际 SHA，不将换版本后的诊断计入原始指纹一致数。仅解释本例。证据见 `b0_master/dc_runs/mapped.bht.jsonl`、`x1_final/dc_runs/{mapped.bht.jsonl,compare_prefix.py,input_delta.mjs,version_audit*.mjs,mapped.audit*.log}`。
- 首次全套单测 4,105 通过、1 跳过、1 失败，千单元时序标注用时 545 ms，原断言为小于 500 ms。两版各自单独复验也分别用了 663、716 ms。保留原阈值及失败记录，见 `x1_final/dc_runs/all.log` 和两版 `dc_runs/timing_scale.log`。

### BHT coarse 与前端版本隔离

合并版与候选分别跑 `--timeline`。预测展开后 1,394,754 个端口，531 层，最大宽度 4,530。13 个换基、1 个最终决策、15 个展开、4 个扫层与最终统计逐项一致。两次真实 SHA 均为 `def70539ff99e55adf735c608009378b5799f86bda1ed0f12479ee06b78e0197`。进程峰值 6,697.82 与 6,636.03 MiB。早于布局的独立对照 `x1_final/dc_runs/coarse.delta.log` 发现两种版本的构图已存在 4,207 个节点的操作符和命名规则版本差异、1,557 处命名推断字段与置信度差异、20 个节点的门类型和推断来源改变。因此 coarse 不能按版本号归一处理。

用 `x1_f1inputs` 建立第二条独立对照。先用 `diff -qr` 确认 B0 的整个 src 与 F1 一致，再仅叠加 X2 和 X1，共 15 个运行时文件差异。旧规则下 BHT coarse 和 mapped 分别复现 `1e223aab9a2d7a0ddc30f8e62d4fafdd73c2c88ecc4b0164bd499bac265dcac0` 和原 mapped SHA，全部共同检查点一致。新版则按 B0 合并后规则独立对照，未替换生产版本或回退识别结果。证据见上述三个目录中的 `dc_runs/{coarse,mapped}.bht.jsonl`、`x1_f1inputs/dc_runs/{overlay,bht_coarse}.log`。

X1 在 `x1_final` 的第二次布局专项 275/275，`npm test` 重跑 4,106 通过、1 跳过，架构检查 619 模块、1,781 依赖，文档通过。见 `dc_runs/{round2,pass2}.log`。默认 native-layered 无探针 47 图对 X2 的 188 个指纹全部一致。三个档位的基准布局中位 538.2 / 3,072.4 / 8,109.2 ms。不同负载下的相邻单次结果不作提速估计。

### 复查材料化节点和修复后复测

`x1_final` 为中间候选。首次原限时回归 47/47、282/282。进一步检视发现图的 `nodes.map` 可在测量后被替换，或者通过数组的 `Symbol.species` 保留物化节点。P2 时换掉端口记录会漏报原来的 `missing-endpoint-port`。以 `dc_runs/foreign_mapper.mjs` 重现，在实际调用位置只取一次 map，已证明为本地快照且使用普通数组映射时才走短路径。对外部数据、非标准映射和数组物种保留编码索引。两种反例均检查报错相位、端口 ID、读取次数和输入不变。

- 提交候选 `x1_guard` 的 `dc_runs/{guard,focus,all_focus,all,focus_alive}.log` 分别记录 70/70、120/120、275/275、单测 4,108 通过和 1 跳过，以及相同的存活关系与十节点指纹。架构 619 模块、1,781 依赖，无未解析、越界和环。文档检查通过。真实 Chrome 上的 `netlist_cycle_e2e` 与 `workspace_response_transfer_e2e` 通过，覆盖反馈总线、Worker 回复失败、旧视图、日志详情与 JSONL、分块重试，见 `dc_runs/browser.log`。
- `node tools/profile_anchor_layout.mjs --plain` 对 X2 的 47 × 4 项全等，`npm run benchmark` 三档布局中位 459.9 / 2,914.1 / 7,431.8 ms，均 routed、零违规。BHT mapped 原配额复验成功，用时 90.16 s、峰值 RSS 1,756.27 MiB。与合并后的 B0 比较，实际指纹及上述各项采样、端口和宽度均一致。
- Windows 专用编译器和启动测试在本机隔离目录 `dc_runs/r3-x1-guard-1214/` 运行。以 `34008140` 为底，单独叠加候选，复核包内 5 个运行时文件和 ELK 许可。ZIP SHA-256 为 `387e8e31e9298bc01320be9e09c8a341ddec1afe46661c3431051765fbad7222`。
- BHT coarse 复验成功，用时 237.88 s，峰值 RSS 5,593.70 MiB。与 B0 同样的 531 层、4,530 最大宽度、1,394,754 端口，13 个换基、1 个最终决策、15 个展开、4 个扫层、最终统计和产品指纹全部一致。原始记录是 `x1_guard/dc_runs/{mapped,coarse}.bht.jsonl`，对照使用 `compare_prefix.py` 中的 `check`，把参照路径显式设为 `b0_master` 下的同名记录。

修复后的 `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 首次即通过 47/47、282/282。严格样本最大布局 23,730 ms。完整矩阵 proc、coarse、mapped 各 94/94，Bus、Bits 各 141/141，最大用时 dp_020 mapped Bus 39,081 ms。逐项核对 native-layered、严格布线、全图、无回退、45,000 ms 原限时和零硬违规。见 `x1_guard/dc_runs/{strict47.json,strict.log,benchmark.log,mapped.log,mapped.exit,netlist_stages_report.json}`。

### BHT proc 与全图时间线

`x1_guard/dc_runs/proc.bht.jsonl` 对 F1 共同进度的 14 个换基、1 个最终决策、23 个展开、4 个扫层与最终统计全部一致，15 次扫层后交叉数为 67,240,507。展开 3,818,793 点、3,861,555 段、72,467 链、7,712,237 端口，542 层，最大宽度 11,928。展开用时 113.92 s，P3 用时 415.05 s。开始和结束时一分钟负载约为 96.6 和 101.7。第 616 s 左右刚进入虚点合并，在 620 s 上限后终止，进程 621.47 s、峰值 RSS 10,276.62 MiB、33,129 映射。原先在低负载完成的 P4 等后续相位本次未测得，不能凭这一对时间判定算法回退。

按原资源在独立新进程内依次跑 `flat_mapped`、`flat_coarse`、`netcard`。下表为带时间线的定位数据。分母为 F1 已返回的采样或最终决策，分子为实际可逐项核对且一致的记录。未返回的状态不给分。三图的恢复分量均为 0。全图正式分数留给 G1 和 F2 的无探针入口。

| 全图 | 换基 | P2 决策 | 展开 | 扫层 | 最后进度 | 进程 s | 峰值 RSS MiB | 映射数 |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: |
| flat_mapped | 16/16 | 0/1 | 0/19 | — | P2 换基，超时 | 1,201.93 | 21,033.62 | 62,060 |
| flat_coarse | 16/16 | 0/1 | 0/19 | — | P2 换基，超时 | 1,202.50 | 17,637.13 | 53,385 |
| netcard | 16/16 | 0/1 | 0/24 | 0/5 | P2 换基，超时 | 1,202.28 | 12,142.99 | 39,938 |

mapped 在首分量 1,183,599 点、2,416,523 边处的 16 个换基采样全部一致。第 16,384 次换基时，F1 → 合并后 X1 的 heapUsed 为 12,940.45 → 11,282.39 MiB，同点 RSS 15,334.21 → 14,031.71 MiB。两版本的规范图和首分量输入摘要均相同。首分量视图和结构排序分别花费 139.3 和 117.6 s，历史为 69.0 和 58.8 s。共享服务器负载不同且同期有上游合入，仅作为同点存量证据。

coarse 首分量 1,193,731 点、2,254,568 边。规范图、首分量输入摘要和 16 个换基采样均相同。第 16,384 次换基时，heapUsed 12,232.27 → 10,821.65 MiB，同点 RSS 14,223.34 → 12,896.15 MiB。首分量视图和结构排序分别 133.6 和 117.5 s。两张 flat 图都在 P2 达到原限时，没有得到新版本 2,910,375 段时的对照。不能认定 mapped 已完成展开或 coarse 已越过历史失败位置。

netcard 的规范图和结构排序摘要一致。第 8,192 次换基时，heapUsed 8,012.11 → 7,480.00 MiB，RSS 9,922.05 → 9,103.78 MiB。到第 16,384 次，heapUsed 8,177.97 → 8,469.05 MiB，RSS 10,090.08 → 10,089.90 MiB。后一个采样未显示堆存量改善。两次采样没有强制回收，包含短期分配和回收时机的影响。

三次均保留 1,200 s 进程上限与原监控。超时后收尾时间计入进程耗时。共 48/48 个换基采样一致，未到达后续 3 个最终决策、62 个展开、5 个扫层及 1 个最终排序检查点。时间线和逐点核验见 `x1_guard/dc_runs/{full_timeline/,full_timeline.log,compare_prefix.py,prefix_summary.log}`。保留 X1 的依据是独立的可达性检验、同版本回收后存量下降和已完成的等价检查，全图目标仍未达成。
