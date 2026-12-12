# Yosys 综合优化 × NGB 双向联动动态测试夹具

本目录存放 [Yosys 综合优化 × NGB 双向联动动态测试场景](../../../docs/plans/yosys_ngb_bidirectional_qa_scenario_2026_12.md) 对应的输入夹具与交互式 Tcl 驱动脚本。在仓库根目录执行 `npm run test:yosys-release` 可单独复现完整动态回归。正式发布时由 `npm run test:release` 强制执行，环境和验收报告见[标准发布验收](../../../docs/release_acceptance.md)。日常单元测试与离线包均不依赖这套工具链。

## 文件清单

| 文件 | 用途 |
| --- | --- |
| [`soc_opt_demo_large.v`](./soc_opt_demo_large.v) | 独立大型档：top=`soc_opt_demo`、u_core=`core_pipe_large`，各 lane 独立输入，防止 XOR 累积被综合化简；用于真实自动 Canvas / Search-first 验收 |
| [`soc_opt_demo.v`](./soc_opt_demo.v) | 3 层层次化测试电路（含 `$paramod`、重复实例化、死逻辑、CSE、跨边界常量、交叉位序拼接、转义标量网 `\dbg_sig[3:0] `、黑盒、时序 `always` 与可扩展 `LANE_COUNT` 参数） |
| [`soc_opt_demo_core_local.rpt`](./soc_opt_demo_core_local.rpt) | 优化前配套 STA 时序报告（匹配 WNS = -0.42 ns，`u_core` 的 `@module` 作用域下各自独立的 ALU 输出 Slack）。动态测试在 `timing-mismatch` 步骤单独注入 `u_intentional_missing_cell/Z`，验证一条未匹配记录 |
| [`soc_opt_demo_opt_after.rpt`](./soc_opt_demo_opt_after.rpt) | 优化后配套 STA 时序报告（`WNS = +0.08 ns`，用于 Compare 前后 Slack 对照） |
| [`soc_opt_demo_wns_paths.txt`](./soc_opt_demo_wns_paths.txt) | 模拟 EDA Shell `report_timing -max_paths 5` 输出的 WNS 路径速查表（场景 `D3`） |
| [`run_qa_commands.tcl`](./run_qa_commands.tcl) | 交互式 Tcl 驱动脚本，提供 Stage 0–5、D1–D4/D9 快捷命令；其余场景按计划操作浏览器 |

## 快速启动（Linux / `mfs-remote`）

```bash
export NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
tclsh
```

在 `tclsh` 提示符中依次执行：

```tcl
source examples/yosys_adapter/qa_scenario/run_qa_commands.tcl
qa_init /home/wzh/software/yosys_install/yosys /path/to/ngb

# 浏览器打开终端打印的 pairUrl 后，按阶段单步推进：
qa_stage1_hierarchy      ;# rev 2: 测 Overview 与 Pin 级穿墙
qa_stage2_proc           ;# rev 3: 测实时 SSE 选区回传 Yosys select/stat
qa_d1_load_timing before ;# D1: 模块中途加载时序
qa_d3_wns_focus          ;# D3: Shell 推 WNS 瓶颈门到画布
qa_stage3_opt            ;# rev 4: 测 Snapshots rev 3 vs rev 4 Compare
qa_stage4_techmap        ;# rev 5
qa_stage4_abc_clean      ;# rev 6: 测门级映射，自动 Canvas 另用下方大型档
set busy [qa_stage5_busy_test] ;# 默认 1000ms，异步返回当前 owner ticket
qa_wait_owner $busy started   ;# 此时从浏览器/另一控制通道测试 PROVIDER_BUSY
qa_wait_owner $busy           ;# 等待本 ticket 的完成/失败，不会消费选区回执
qa_stage5_trace_delay 2500    ;# 慢查询窗口；之后执行 UI 取消/切模块
qa_stage5_trace_delay 0       ;# 恢复正常延迟

# 结束清理
qa_cleanup
```

`qa_init` 的第二个参数实际用于 start/status/cmd/stop；非法 launcher 在创建 Provider 前失败。原有 `NGB_NODE_BINARY` / `NGB_SERVE_SCRIPT` wrapper 用法仍可独立使用。Owner 管道由一个非阻塞读取者消费；pass 返回已解析的终态 Tcl dict，错误带 `-errorcode`、`-ngbdetails` 与原异常，不再把 started 当作完成。

`qa_open_core` 根据 `soc_opt_demo/u_core` occurrence 导航，保留真实参数特化模块名。`qa_d1_load_timing before|after` 从层次查询作用域，将时序副本写到 `$TMPDIR` 并加载，保持当前模块、Focused 和视口；`qa_cleanup` 删除这些副本。`qa_d2_show_path 0|1` 分别选择本层与跨层的真实端点键，名字或方向不能唯一确定时明确失败。`qa_d3_wns_focus` 显式选择本次瓶颈后再 zoom，避免缩放旧选区。

两份 `.rpt` 夹具没有绑定 Provider revision。运行 `npm run test:live-provider` 可使用版本化 Mock Provider 验证 `Stale timing`。

轻量档只增加 `LANE_COUNT` 不能替代大型档。大型档单独启动：

```tcl
qa_init /path/to/yosys /path/to/ngb examples/yosys_adapter/qa_scenario/soc_opt_demo_large.v
qa_stage1_hierarchy
qa_stage2_proc
qa_stage3_opt
qa_stage4_techmap
qa_stage4_abc_clean
# 浏览器 Refresh 到最新版本，再打开核心：
qa_open_core
qa_large_preflight
# 上面只检查当前单模块 raw cells；uiVerified=0 不证明实际 Whole/自动 Canvas 已验收。
# 浏览器自动化测得实际 Whole 节点数后，再传入该值做联合检查：
# qa_large_preflight $actualWholeNodeCount
```

浏览器验收在第六版用 `abc; clean` 移除映射后不再连接任何单元的中间线。
大型档回归会核对原始 `abc` 和清理后所有单元、端口、引脚连接及公开别名，并单独验证原始图的位展开预算诊断。
需要检查未清理的别名时，第六版使用 `qa_stage4_abc`。

[大图在线场景](../../../docs/plans/yosys_ngb_large_graph_interaction_plan_2026_12.md)从 rev 1 就连接浏览器。手动操作见 [Shell 启动与异步回执](../../../docs/guide/11-shell-bidirectional-workflow.md)。在下方相同的 Yosys、Playwright 和 Chrome 环境下运行 `node tests/e2e/yosys_qa_online_large_e2e.mjs` 可单独采样，结果写入 `dc_runs/yosys_qa_online_large/run-*/`。用 `npm run test:yosys-release` 同时复核诊断和证据，正式发布仍运行 [完整验收](../../../docs/release_acceptance.md)。

持久回归入口（Linux，真实 Yosys；结果在忽略的 `dc_runs/`，不加入默认离线运行依赖）：

```bash
NGB_YOSYS_BINARY=/path/to/yosys python3 -B tests/e2e/yosys_qa_helpers_e2e.py
NGB_YOSYS_BINARY=/path/to/yosys node tests/e2e/yosys_qa_scenario_e2e.mjs
NGB_YOSYS_BINARY=/path/to/yosys python3 -B examples/yosys_adapter/test_dto_aliases.py
NGB_YOSYS_BINARY=/path/to/yosys python3 -B examples/yosys_adapter/test_identity_selection.py
NGB_YOSYS_BINARY=/path/to/yosys python3 -B examples/yosys_adapter/test_trace_projection.py
# 另带既有 Playwright/Chrome 环境运行原 QA helper 大型链路与在线清理：
NGB_YOSYS_BINARY=/path/to/yosys NGB_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs NGB_CHROME=/path/to/chrome node tests/e2e/yosys_qa_helpers_large_e2e.mjs
# 相同浏览器环境还可跑完整时序/日志/Compare与历史/双页专项：
# npm run test:yosys-workflows
# node tests/e2e/yosys_qa_history_pages_e2e.mjs
# 对 test:yosys-qa-scenario 加 NGB_YOSYS_BROWSER=1 开启真实大图浏览器验收。
# 旧版本阅读/Refresh历史、两页真实点击SSE隔离、匿名Rectangle和后端切换：
NGB_YOSYS_BINARY=/path/to/yosys NGB_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs NGB_CHROME=/path/to/chrome node tests/e2e/yosys_qa_history_pages_e2e.mjs
# read rev1 衍生单元的实际 GUI→SSE→Tcl→owner 拒绝与旧选择保留：
NGB_YOSYS_BINARY=/path/to/yosys NGB_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs NGB_CHROME=/path/to/chrome node tests/e2e/yosys_qa_read_selection_e2e.mjs
```
