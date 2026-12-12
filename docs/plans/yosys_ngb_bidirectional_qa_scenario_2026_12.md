# Yosys 综合优化 × NGB 双向联动动态测试场景

> 创建日期：2026-12-11 · 状态：**已就绪（夹具、时序报告与交互式 Tcl 驱动脚本均已齐备）**
>
> 配套夹具目录：[examples/yosys_adapter/qa_scenario/README.md](../../examples/yosys_adapter/qa_scenario/README.md)（含 [`soc_opt_demo.v`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo.v)、[`soc_opt_demo_core_local.rpt`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo_core_local.rpt)、[`soc_opt_demo_opt_after.rpt`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo_opt_after.rpt)、[`soc_opt_demo_wns_paths.txt`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo_wns_paths.txt)、[`run_qa_commands.tcl`](../../examples/yosys_adapter/qa_scenario/run_qa_commands.tcl)）
>
> 关联实现与指南：[10. Live Snapshot Adapter 接入](../guide/10-live-snapshot-adapter.md) · [11. Shell ↔ NGB 双向联动指南](../guide/11-shell-bidirectional-workflow.md) · [Yosys 参考 Adapter](../../examples/yosys_adapter/README.md) · [Provider v1 契约](../design/live_data_provider_contract_v1.md)
>
> [大图在线交互测试计划](yosys_ngb_large_graph_interaction_plan_2026_12.md)补充浏览器保持在线时的连续综合、双向选区和视图切换验收。

---

## 1. 场景设计目标

构造一个**贴近真实芯片综合流程、可单步推进的动态测试场景**：在真实 Yosys 进程中对一个 3 层层次化数据通路电路依次执行 `read_verilog → hierarchy → proc → opt → techmap → abc`，**在每个优化阶段都同步操作 NGB 浏览器与 Tcl Shell 双向联动**，专门用来动态暴露以下几类单测难以覆盖的真实集成问题：

1. **跨版本状态一致性**：综合 pass 改变网表拓扑后，层次树、选区、视口、Compare 快照、历史栈与时序新鲜度是否串脏。
2. **真实脏网表语法与命名**：`$paramod` 参数特化模块、`$abc$`/`_0123_` 匿名网、多 bit 交叉切片拼接、常量位混拼、转义标量网 `\dbg_sig[3:0] `、黑盒与悬空引脚在 `DTO → IR → Layout → SVG/Canvas 2D → Tcl 回调` 全链路是否失真。
3. **双向闭环体验**：Shell 指挥画布（`gui_open_module` / `gui_focus` / `gui_show_path`）与画布回传 Shell（`gui_get_selection` + `::ngb::OnSelection` SSE 实时触发 Yosys `select` / `stat`）是否流畅、不阻塞、不注入。
4. **渲染与性能边界**：`abc` 门级展开后规模跃升时，SVG ↔ Canvas 2D 自动切换、命中等价、Compare 双画布及离线 SVG 导出是否一致。
5. **异常与并发韧性**：写锁繁忙（`PROVIDER_BUSY`）、慢查询取消（`CANCELLED`）、版本淘汰（`STALE_REVISION`）、SSE 断线重连、父进程强杀清理与日志脱敏。

---

## 2. 拟构造的测试电路：`soc_opt_demo`

轻量场景 RTL 用于精细逐点检查。真实大图另用 `soc_opt_demo_large.v` 的独立可观察 lane（默认 `LANE_COUNT=8`）：必须先检查指定单模块 abc 后的 raw cells 与实际 Whole 节点均 >2,000，再验收自动 Canvas。原轻量电路的 XOR 累积可被化简，不能只增加其参数来证明大图规模。

### 2.1 三层层次结构

```text
soc_opt_demo (Top)
  ├── u_core (core_pipe)                  # 第 2 层：含流水线寄存器、胶合逻辑、公共子表达式
  │     ├── u_alu_lo (alu_slice WIDTH=8)  # 第 3 层：参数化实例 A（8-bit）
  │     ├── u_alu_hi (alu_slice WIDTH=4)  # 第 3 层：参数化实例 B（4-bit，触发 Yosys $paramod）
  │     └── u_alu_dup (alu_slice WIDTH=4) # 第 3 层：同参数重复实例化（检验多 occurrence 消歧）
  ├── u_ctl  (ctrl_unit)                  # 第 2 层：含死代码分支、恒等冗余、组合 always
  └── u_sram (sram_macro, (* blackbox *)) # 第 2 层：黑盒宏单元 + 悬空输出引脚
```

### 2.2 刻意埋入的 7 类综合优化特征与边界陷阱

| 埋点 | 电路写法示意 | 期望在哪个阶段触发测试 |
| --- | --- | --- |
| **死逻辑与恒假分支** | `if (1'b0) dead_r <= a + b;`、`assign z = (a ^ a) \| (b & 1'b0);` | `opt`（`rev 3 → rev 4`）彻底消除，Compare 准确标 `removed` |
| **公共子表达式（CSE）** | 两路重复计算 `a[3:0] + b[3:0]` 后按 `sel` 选择 | `opt` 合并共享，Compare 呈现多对一/局部 `restructured` |
| **跨模块常量传播** | `u_alu_hi` 高位接入 `{2'b00, b[1:0]}` | `opt` + `abc` 化简高位逻辑，验证跨边界位切片与常量驱动 |
| **交叉位序拼接** | `assign swapped = {lo_y[3:0], hi_y[3:0]};` | 验证 `Buses` / `Bits` 切换、Split/Join 抽头位号与选中子区间 `net:lo_y[3:0]` |
| **转义标量网** | `wire \dbg_sig[3:0] ;`（单 bit 标量，名字形似总线） | 验证不被误拆为 4 bit 向量，且点击后经 SSE → Hex → Yosys `select` 精准命中 |
| **黑盒与悬空端口** | `(* blackbox *) sram_macro` + `.nc_out()` 空连接 | 验证 `Hierarchy Overview`、Pin 穿墙告警、跨层追踪黑盒边界诊断 |
| **时序 `always` 过程** | `always @(posedge clk or posedge arst)` 带使能与异步复位 | 验证 `read`（衍生 `proc` 快照）→ `proc`（真实 `$adff`）的演进与 `Conventional` 门形 |

### 2.3 配套时序报告夹具（弥补 Yosys 无内置 STA）

由于 Yosys 本身不生成 STA 时序，为完整动态测试“看模块临时挂时序”、“Show Path 看时序”、“Shell WNS 路径联动”和“优化前后 Slack 对比”，配套构造 3 份标准 NGB STA 格式时序文件：
- `soc_opt_demo_core_local.rpt`：模块级（`LocalDesign`）+ 多实例 `@occurrence`（区分 `u_alu_hi` 与 `u_alu_dup`）时序报告，含关键负 Slack（如 `WNS = -0.42 ns`）、AT/RT/Delay/Slew，并**故意留出 1 个未覆盖 cell**（用于测漏配诊断）。
- `soc_opt_demo_opt_after.rpt`：对应 `opt`/`abc` 优化后的时序报告（`WNS` 从 `-0.42 ns` 改善至 `+0.08 ns`），用于 Compare 双侧前后时序对照。
- `soc_opt_demo_wns_paths.txt`：模拟 Shell `report_timing -max_paths 5` 输出的 WNS 关键路径清单（含跨 3 层层次路径 `soc_opt_demo/u_core/u_alu_lo/...`），用于驱动 Shell → GUI 跳转与路径成图。

---

## 3. 六阶段动态联调剧本（Stage 0 → Stage 5）

### Stage 0：环境拉起与初始读入（`read_verilog` → `rev 1`）

- **Yosys / Shell 动作**：
  1. 通过环境变量设置 `NGB_PROVIDER_TOKEN`（不出现在命令行）。
  2. 启动常驻 `examples/yosys_adapter/yosys_provider.py` 加载 `soc_opt_demo.v`，产出 `rev 1`（`sourcePass = read`）。
  3. 在 Tcl Shell 中 `source tools/eda/ngb.tcl`、`::ngb::ExportShellCommands`，通过 `start_provider_gui.sh` 执行 `gui_start`（SSH 环境下自动 `--no-open` 打印 `pairUrl`）。
  4. 加载 `examples/yosys_adapter/selection_bridge.tcl` 并执行 `::yosys_ngb::Attach $state $providerChan` 挂载实时选区回传。
- **动态验证点**：
  - [ ] 浏览器通过本地代理打开，工作目录零 `.v` / `.json` 落盘文件。
  - [ ] Live 状态条准确显示 `rev 1` 及衍生快照说明（未伪称已在 live DB 运行 `proc`）。
  - [ ] `Navigator → Hierarchy` 仅按需懒加载顶层与展开节点。
  - [ ] `ps aux` 检查命令行中 **0 处** 出现 `NGB_PROVIDER_TOKEN`。

### Stage 1：层次特化（`hierarchy` → `rev 2`）—— 测层次概览与 Pin 级双向穿墙

- **Yosys / Shell 动作**：通过 owner 管道下发 `{"id":"s1","op":"pass","name":"hierarchy"}`。
- **GUI + Shell 双向操作**：
  1. 观察浏览器收到 `revision.changed`（`rev 1 → rev 2`），确认**不会强行打断当前阅读视口**；手动刷新切到 `rev 2`。
  2. 在顶层 `soc_opt_demo` 点击 **`Overview`**（`Hierarchy Overview`），查看 `u_core`、`u_ctl`、`u_sram` 的直连总线与胶合逻辑虚线摘要；点击胶合虚线边并点击 **`Focus glue logic`**。
  3. **Pin 级向下穿墙**：在画布双击 `u_core` 的多 bit 引脚穿入 `core_pipe`，再双击 `u_alu_hi`（`$paramod` 特化实例）的具体引脚穿入 4-bit `alu_slice`；再双击黑盒 `u_sram` 引脚确认给出 `warning` 且保留当前视图。
  4. **Pin 级向上穿墙**：在 `u_alu_dup` 内部双击 Primary Port 返回 `core_pipe` 并居中高亮对应 `hinst` 引脚与父层线网；用模块下拉直接打开 `alu_slice`（无 occurrence 上下文）再双击端口，确认弹出 `Occurrence chooser` 让用户选 `u_alu_hi` 或 `u_alu_dup`。
  5. 连续按 `Alt+Left` / `Alt+Right` 验证统一 `View History` 往返无漂移。
  6. 切换 `Settings → Display → Connections` 的 `Buses` / `Bits`，核对 `swapped` 的 Split/Join 抽头位序，并核对 `\dbg_sig[3:0] ` 保持单 bit 标量。

### Stage 2：过程降级（`proc` → `rev 3`）—— 测双向选区联动（推 + 拉 + Shell 反向指挥）

- **Yosys / Shell 动作**：下发 `{"id":"s2","op":"pass","name":"proc"}`（将 `always` 降级为真实 `$adff`/`$mux`），浏览器刷新至 `rev 3`。
- **GUI → Shell（实时推送 + 主动拉取）**：
  1. 在浏览器依次点击：① 普通寄存器 `$adff`；② `u_alu_lo` 内算子；③ 多 bit 区间 `net:lo_y[3:0]`；④ 转义标量网 `\dbg_sig[3:0] `。
  2. 核对 Tcl 侧 `::ngb::OnSelection` 均在 200ms 内触发，且 `selection_bridge.tcl` 通过 Hex 编码 + `memfd` 驱动 Yosys `select -read` + `stat` 返回正确的真实选中对象计数（转义名、`$paramod` 名不触发 Tcl/Shell 注入或报错）。
  3. 在 Tcl Shell 敲 `gui_get_selection -type instance`、`gui_get_selection -type net` 与 `gui_get_selection -raw`，核对返回的 `sourceRevision == 3`、`occurrencePath`、`unitId`、`localId` 准确无误；SSE envelope 对应字段为 `documentRevision`。原 `dbg_sig[3:0]` 是 alias scalar，没有独立几何时不要求直接点击不存在的边；完整标量桥接使用独立参与逻辑的专项 fixture。
- **Shell → GUI（命令行指挥画布）**：
  4. 在 Tcl Shell 依次执行：
     - `qa_open_core`（通过 `soc_opt_demo/u_core` occurrence 获取真实参数特化模块）
     - `gui_focus u_alu_lo -fanin 2 -fanout 2`
     - `qa_d2_show_path 1`（先用 `path find` 的真实端点键消歧，验证在 Yosys Adapter 返回显式层次/黑盒边界时界面清晰标示 `Partial` 与边界原因，不崩溃）。
  5. 切换 `Gate symbols`（`Rectangles` ↔ `Conventional`）核对 MUX 顶选端与算子圆符号显示正常。

### Stage 3：逻辑优化（`opt` → `rev 4`）—— 测 `rev 3` vs `rev 4` Live Snapshot Compare

- **Yosys / Shell 动作**：下发 `{"id":"s3","op":"pass","name":"opt"}`（消除死逻辑、常量传播、合并冗余子表达式）。
- **GUI + Shell 双向操作**：
  1. 打开顶部 Live 状态栏 **`Snapshots`** 面板，执行 `Reload revisions`，核对历史列表包含 `rev 1 (read)` ~ `rev 4 (opt)`。
  2. 设置 `A = rev 3 (proc)`、`B = rev 4 (opt)`，指定 `qa_core_occurrence` 返回的真实特化模块名（另测 `soc_opt_demo`），点击 **`Compare snapshots`**。
  3. 核对五类结构映射差异：
     - 死逻辑分支准确标为 **`removed`**；
     - 未变寄存器/实例标为 **`matched` / `replaced`**；
     - CSE 合并按真实结构映射记录为 removed/changed/restructured；存在 N:M 组时验证其展示，不强制本例必然产生 N:M；
     - 界面明确注明为“结构映射，非形式化等价证明”。
  4. 点击变化簇一键进入双侧同步 `Focused`；验证 `Sync pan / zoom` 与 `Center match on click`；分别在 A 侧和 B 侧点击单元，核对 SSE 选区事件里的 `side`（`A`/`B`）与 `documentRevision`（`3`/`4`）严格区分、不串侧。

### Stage 4：工艺映射与门级综合（`techmap` → `rev 5`，`abc` → `rev 6`）—— 测 Canvas 2D、1:N 映射与时序新鲜度

- **Yosys / Shell 动作**：依次下发 `{"id":"s4","op":"pass","name":"techmap"}`（`rev 5`）和 `{"id":"s5","op":"pass","name":"abc"}`（`rev 6`，将算子打散为大量底层门电路）。
- **GUI + Shell 双向操作**：
  1. **Canvas 2D 自动切换与等价性**（独立大型夹具指定模块 >2,000 节点并显式 Whole；轻量档强制 `display renderer canvas` 仅补充后端切换证据）：
     - 核对自动切入 Canvas 2D 后画布 DOM ≤ 8，平移/缩放流畅无阻塞，鸟瞰（`< 0.25`）/中景（`< 0.65`）/精读（`>= 0.65`）三档 LOD 切换正常；
     - 在 Canvas 2D 下点选 `$abc$` 匿名门与多段线网，核对高亮与 SSE 回传 Yosys `select/stat` 均与 SVG 后端 100% 一致；
     - 执行 **Export SVG**，离线独立打开导出的 `.svg`，核对样式与几何完整无缺。
  2. **粗粒度 → 细粒度 1:N 对比**：在 `Snapshots` 对比 `rev 4 (opt)` vs `rev 6 (abc)`，核对一个加法器/算子展开为多个底层门后的 1:N 结构映射展示可读且有界（不卡死）。
  3. **时序新鲜度与空 STA 防护**：
     - 核对默认 Yosys `timing.getOverlay` 返回带 `yosys-no-sta` 的版本化空 overlay，**不伪造 Slack**；
     - 通过 Mock/模拟时序导入一份绑定 `rev 5` 的时序快照，再推进到 `rev 6`，核对界面立即标出 **`Stale timing`** 告警并灰显旧徽标，不误导用户。

### Stage 5：故障注入、写锁、取消与退出清理压测

- **故障注入 1（写锁繁忙 `PROVIDER_BUSY`）**：`set ticket [qa_stage5_busy_test]` 异步下发允许的 1000ms 持锁 pass；`qa_wait_owner $ticket started` 后在浏览器执行 Focused → 核对温和提示、Process Log 恰一条 `provider.busy` warning、**当前画布保持可用不白屏**；等待本 ticket 终态后重试成功。2500ms 持锁仍应被拒绝。
- **故障注入 2（慢查询取消 `CANCELLED`）**：`qa_stage5_trace_delay 2500` 下发 `milliseconds` 字段，在浏览器触发 `Focused` 查询后 300ms 内点击取消或切到另一模块 → 核对向 Provider 发送 `design.cancelRequest`、Process Log **不记 `error`**、迟到响应绝不覆盖新视图。
- **故障注入 3（版本淘汰 `STALE_REVISION`）**：连续推进超过 16 个快照后，尝试在 `Snapshots` 读取已被清退的 `rev 1` → 核对返回 `STALE_REVISION` 并保留原画布。
- **故障注入 4（SSE 断线恢复与父进程清理）**：
  - 模拟短暂断开 SSE 期间点击 2 个对象，重连后核对按 `Last-Event-ID` 补发且不重复触发回调；
  - 正常 `gui_stop` 后核对进程与状态文件清理；再另起一轮直接 `SIGKILL` 宿主 Shell，核对 `--parent-death` 在 3 秒内自动终止后台 `ngb` 且无僵尸进程。
- **日志与脱敏终审**：打开浏览器底部 `Log` 面板，点击详情并导出 JSONL，核对所有失败/警告事件具备 `operation`、`code`、`details.error`，且全文检索 **0 处** 泄露 `NGB_PROVIDER_TOKEN` 或 RTL 源码原文。

---

## 4. 开发人员高频实战子场景（时序、WNS 路径与日常排障）

以下 9 个子场景覆盖芯片综合 / STA 开发者日常最高频的交互动作，穿插在 Stage 2 – Stage 4 中动态执行：

### 子场景 D1：画布上看某个模块，临时加载该模块的时序看情况
- **操作**：
  1. 在画布已经钻入 `u_core`（或具体实例 `u_core/u_alu_hi`）并处于 `Focused` / `Whole` 状态下，不切走页面：
     - **GUI 入口**：通过 `File → Netlist + Timing → Add timing file(s)…`、`Paste timing…` 或直接 `Ctrl+V` 粘贴 `soc_opt_demo_core_local.rpt`；
     - **Shell 入口**：在 EDA Shell 敲 `gui_load_timing ./work/soc_opt_demo_core_local.rpt`（或 `::ngb::Cmd $st timing add ...`）。
  2. 在 `Settings → Timing` 依次切换 `Worst Slack` / `AT` / `RT` / `Delay` / `Slew` / `All` 并修改 `Threshold`（如从 `0.0` 调到 `0.1`）。
- **重点核对**：
  - [ ] 加载时序后**不丢失当前所在模块、`occurrencePath`、`Focused` roots 与视口位置**。
  - [ ] 同一模块定义的两个实例（`u_alu_hi` vs `u_alu_dup`）严格按 `occurrence` 隔离时序，不串 Slack。
  - [ ] 点击故意未覆盖的 cell，`Inspector → Timing` 准确说明漏配原因并可一键写入 `Log`。

### 子场景 D2：画布上 `Show Path`，同时看路径上的时序
- **操作**：
  1. 在已加载时序的模块（及跨层 `Across hierarchy` 模式）中，选定起止端点执行 `Show Path → Apply`。
  2. 打开 `Path information` 核对 `Min / Max levels`，关闭报告回到路径子图，切换 `Settings → Timing` 指标（`Worst Slack` / `AT` / `RT` / `Delay` / `All`）观察沿途每个逻辑门、引脚与端口的时序徽标。
  3. 从 `Show Path` 导出离线 SVG，单独用浏览器打开核对时序徽标样式（描边、颜色、字号）是否完整保留。
- **重点核对**：
  - [ ] `Show Path`（本层与跨层）投影出的节点和引脚均正确保留时序标注，不因路径投影丢失 `occurrence` 映射。
  - [ ] 切换时序显示指标时，路径查询本身不被清空，且徽标即时刷新。

### 子场景 D3：在 Shell 里看 WNS 路径，一键查看画布上对应单元
- **操作**（模拟开发者在 Shell 跑完 `report_timing -max_paths 5`，拿到 WNS 路径上的起止点与途经门）：
  1. **看整条 WNS 路径**：在 Tcl Shell 执行 `gui_show_path -from {<wns_start>} -to {<wns_end>} -cross_hier`。
  2. **看 WNS 关键瓶颈门及其邻域**：当前画布停留在顶层 `soc_opt_demo`（或处于 `Overview` / `Search-first`），执行 `qa_d3_wns_focus`。自定义瓶颈时先 `qa_open_core`，再 `gui_focus`、显式 `selection set <本次对象>`、最后 `selection zoom`；focus 不自动建立 selection。
  3. **多门联合定位**：把 WNS 路径上 3 个关键门通过 `focus add` 追加进同一张 `Focused` 画布，观察它们之间的连线与 Slack 递减过程。
  4. **双向核对**：在画布上点选该瓶颈门的前一级驱动门，Shell 立刻通过 `gui_get_selection -type instance`（或 `OnSelection`）拿到名字继续查属性/扇出。
- **重点核对**：
  - [ ] 画布处于 `Overview` / `Search-first` / 不同模块时，Shell 下发 `gui_focus` / `gui_show_path` 能正确切换并居中可见，不会静默无反应。
  - [ ] 传入带层次路径或转义字符的 WNS 单元名时，若当前模块不匹配，返回明确错误码（`OBJECT_NOT_FOUND`）而非误选同名对象。

### 子场景 D4：高扇出全局网（`clk` / `arst`）遮挡数据通路 → 临时隐藏布线
- **操作**：选中 `clk` 线网，在 `Inspector → Connections → Net routing` 取消勾选 `Route net`（或 Shell 执行 `::ngb::Cmd $st net route clk off`）。
- **重点核对**：
  - [ ] `clk` 几何连线消失、数据通路瞬间清爽，但 Inspector 里的驱动/负载列表与 `Focused` 追踪不受影响。
  - [ ] `Ctrl+Z` 撤销能恢复 `clk` 布线；对派生总线区间（如 `a[7:4]`）执行 `net route off` 正确返回 `INVALID_ARGUMENT`。

### 子场景 D5：画布上查重收敛（Reconvergence）定位时序/毛刺瓶颈
- **操作**：在 `core_pipe` 的 `Focused` / `Whole` 视图中打开 `Navigator → Analysis → Reconvergence`，点选重收敛条目高亮两条独立路径并点 `Locate` 居中。
- **重点核对**：在 SVG 与 Canvas 2D 下重收敛两条分支均正确高亮，切回普通选区后高亮干净清除。

### 子场景 D6：大模块 `Search-first` + 顶栏全局搜索 `/` 多根追加聚焦
- **操作**：在 `abc` 扩大档（> 2,000 门）进入 `Search-first` 空画布 → 按 `/` 全局搜索 3 个关键门/总线，依次点击 `+ Focus`（`Add to Focused`）合入同一画布，按 `F` 居中放大，再调大 `Fanin / Fanout` 深度。
- **重点核对**：激活其他模块的搜索结果时，原模块的 Focused roots 与选区绝不串入目标模块。

### 子场景 D7：Compare 双侧独立时序对照（优化前 WNS `-0.42 ns` vs 优化后 `+0.08 ns`）
- **操作**：在 Compare 中 A 侧挂优化前网表 + `soc_opt_demo_core_local.rpt`，B 侧挂优化后网表 + `soc_opt_demo_opt_after.rpt`，对同名输出端口拉出联动扇入锥，核对两侧 Slack 改善与差异高亮。
- **重点核对**：A/B 两侧时序互不覆盖；从 Compare 单侧 `Show Path` 导出 SVG 保留该侧时序徽标。

### 子场景 D8：导出 SVG 与 Golden 复现问题现场
- **操作**：在 `Show Path + Timing` 视图执行 `File → Export SVG` 与 `File → Save Golden`；刷新/清空工作台后重新加载同网表并 `Load Golden…`。
- **重点核对**：Golden v5 准确恢复模块、连接模式（`Buses`/`Bits`）、`Show Path` 查询与视图状态；Golden 不保存 camera，加载成功后 Fit。若网表已变更，源指纹校验给出明确提示并保留旧工作区。

### 子场景 D9：多标签页并行工作（`p1` 看全局架构，`p2` 当 Shell 专用 WNS 追踪屏）
- **操作**：同一后端配对两个浏览器标签页 `p1`、`p2`；在 Shell 用 `pages` 确认两页在线，定向向 `p2` 发送 `::ngb::Cmd $st --page p2 focus replace <wns_cell>` 与 `timing open`。
- **重点核对**：操作 `p2` 时 `p1` 的模块、视口、选区纹丝不动；在 `p1` 与 `p2` 分别点击对象，SSE `OnSelection` 事件的 `pageId` 准确区分。

---

## 5. 重点抓 Bug 核查清单（动态测试时优先盯紧）

| # | 易出 Bug 的场景 | 重点观察指标 |
| --- | --- | --- |
| 1 | `rev N → rev N+1` 升级后旧选区残留 | 推进版本后旧对象若已被 `opt` 删掉，选区、Inspector 与 `gui_get_selection` 不得报错崩溃或指向错误对象 |
| 2 | `$paramod` 与转义名往返 | 含 `\`、`$`、`'`、`[3:0]` 的模块/实例/线网在搜索、Pin 穿墙、SSE JSON 与 Yosys `select` 中是否逐字一致 |
| 3 | Compare A/B 跨版本选区回传 | 在 `rev 3`（A 侧）点击门，回传 live rev4 时应先明确返回 `STALE_REVISION`，同名仍不能应用到当前设计；当前版本的不存在对象返回 `OBJECT_NOT_FOUND` |
| 4 | Compare 退回 Single 后的 SSE 状态 | 退出 Compare 后再点选对象，`event.side` 是否准确恢复为 `null` 而非残留 `A`/`B` |
| 5 | `abc` 后超长匿名门名在 Canvas 2D 的排版 | `$abc$...` 长名称是否按边界截断，不溢出门框、不遮挡引脚文字 |
| 6 | 写锁 `PROVIDER_BUSY` 后的 UI 状态恢复 | 失败后工具栏按钮、loading 指示器、历史栈是否恢复可点击，不出现永久 disabled |
| 7 | `read` 阶段衍生 `proc` 快照的选区边界 | 在尚未运行 `proc` 的 `rev 1` 点击衍生出的单元，回传 Yosys live DB 时应按契约返回 `OBJECT_NOT_FOUND` 且不崩溃 |
| 8 | 跨阶段 `Alt+Left/Right` 历史栈 | 版本通知保留旧展示；Refresh 后清空旧 history，Alt 后退/前进安全无操作且不记 error。同版本历史仍能恢复；不要求未实现的跨版本历史恢复能力 |
| 9 | Canvas 2D ↔ SVG 切换时的选区与视口保持 | 在 `rev 6` 手动切换 `Renderer: SVG ↔ Canvas 2D`，当前选中对象与视口中心是否不丢失 |
| 10 | 大图 `Focused` + `Buses/Bits` 联动 | 在 `rev 6` 扩大档对多 bit 总线建 `Focused` 再切 `Bits`，是否遵守节点预算并保留 `Partial` 诊断 |
| 11 | 看模块中途挂时序丢现场 | 钻入子模块或 `Focused` 后加载/粘贴时序，是否把用户踢回顶层或重置视口/roots |
| 12 | `Show Path`（含跨层）与时序叠加丢失 | 开启 `Show Path` 后时序徽标是否消失、切换 `Slack/AT/RT/Delay` 是否清空路径查询 |
| 13 | Shell 推 WNS 单元时跨模块/模式静默失效 | 浏览器停在 `Overview` / `Search-first` / 顶层时，Shell 下发子模块 WNS 单元定位是否清晰报错或正确跳转 |
| 14 | 多页签 `p1` / `p2` 串页 | 向 `--page p2` 发命令或选点时是否误改 `p1` 画布，SSE `pageId` 是否准确 |

---

## 6. 配套交付物与执行入口

所有场景所需文件均已就绪并隔离在可选目录 `examples/yosys_adapter/qa_scenario/`（不进入默认单测与离线发布包）：

1. 电路夹具：[`soc_opt_demo.v`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo.v)
2. 时序与 WNS 夹具：[`soc_opt_demo_core_local.rpt`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo_core_local.rpt)、[`soc_opt_demo_opt_after.rpt`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo_opt_after.rpt)、[`soc_opt_demo_wns_paths.txt`](../../examples/yosys_adapter/qa_scenario/soc_opt_demo_wns_paths.txt)
3. 交互式 Tcl 驱动：[`run_qa_commands.tcl`](../../examples/yosys_adapter/qa_scenario/run_qa_commands.tcl)（快速启动命令见 [`qa_scenario/README.md`](../../examples/yosys_adapter/qa_scenario/README.md)）
