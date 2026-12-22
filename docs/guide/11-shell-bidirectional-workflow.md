# 11. Tcl / Python Shell ↔ NGB 双向联动完整指南

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[10. 接入只读 Live Snapshot Adapter](10-live-snapshot-adapter.md)

本章提供 **EDA Shell（Tcl 8.5+ / Python 3.6+）与 Netlist Graph Builder（NGB）双向联动**的端到端实战指南：如何在启动 Shell 时一键无感拉起 NGB（含 Linux SSH 无桌面集群）、如何从命令行直接指挥画布（模块、聚焦、跨层路径、时序），以及如何把浏览器里的点选结果实时回传给 EDA Shell（主动拉取 + SSE 实时推送）。

---

## 11.1 两种协作模式怎么选

| 模式 | 适用场景 | 数据入口 | 双向联动能力 |
| --- | --- | --- | --- |
| **模式 A：Tcl / Python Shell 命令联动**（开箱即用） | 已有 Verilog / 时序文件，希望在 EDA Tcl/Python Shell 里像 DC GUI 一样一键看图、追路径、查选中对象 | 启动参数或 `design open` / `timing open` | `gui_start` / `gui_focus` / `gui_show_path` / `gui_get_selection` / `::ngb::OnSelection`（SSE） |
| **模式 B：Live Data Provider 内存直连** | 综合或 STA 工具已有内存数据库，希望直接查看设计或比较不同综合阶段 | `--provider http://127.0.0.1:<port>` + `NGB_PROVIDER_TOKEN` | 按来源能力启用层次分页、对象搜索、时序查询、版本推送与 `Snapshots` 对比。不能把文件追加到 Live 快照中（见 [第 10 章](10-live-snapshot-adapter.md)） |

---

## 11.2 准备启动器与脚本路径

- **Linux 单文件二进制（推荐给内部集群）**：`ngb`（来自 Release TAR.GZ 或 CMake 构建产物），配套脚本位于 `tools/eda/ngb.tcl` 与 `tools/eda/ngb_shell.py`（CMake 默认安装于 `<prefix>/share/netlist_graph_builder/`）。
- **源码仓库直接运行**：仓库根目录 `./ngb`（Linux/macOS）或 `.\ngb.cmd`（Windows）；其中 `ngb.tcl` 的 `StartGui` 与 `ngb_shell.py` 的 `Shell` 面向 Linux 原生 `ngb`（若未加入 `PATH`，显式传入 `-binary /path/to/ngb` 或 `Shell(binary="/path/to/ngb")`）。

---

## 11.3 Tcl Shell ↔ NGB 完整用法（`tools/eda/ngb.tcl`）

[`tools/eda/ngb.tcl`](../../tools/eda/ngb.tcl) 仅依赖原生 **Tcl 8.5+**，无需 `Tcllib` 或外部 Shell 拼接。

### 1. 加载脚本并导出 DC 风格快捷命令

```tcl
source /path/to/tools/eda/ngb.tcl

# 可选：把 7 个高层命令导入全局命名空间（若全局已有同名命令会安全报错，不静默覆盖）
::ngb::ExportShellCommands
```

导出的 7 个快捷命令为：`gui_start`、`gui_stop`、`gui_open_module`、`gui_focus`、`gui_show_path`、`gui_load_timing`、`gui_get_selection`。不导出时也可以直接用 `::ngb::gui_start` 等带命名空间的形式调用。

### 2. 一键拉起工作台（`gui_start` / `::ngb::StartGui`）

```tcl
# 最简启动（自动查找 PATH 中的 ngb，自动生成 $TMPDIR/ngb-$USER-$PID.state）
set url [gui_start -binary /opt/eda/bin/ngb -netlist ./work/top.v -timing ./work/setup.rpt -module top]
```

**`StartGui` 完整参数表**：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-binary <path>` | `PATH` 中的 `ngb` | NGB 启动器可执行路径 |
| `-state <path>` | `$TMPDIR/ngb-$USER-$PID.state` | 会话状态文件路径（自动按用户与 PID 隔离） |
| `-netlist <path>` | 无 | 启动时自动加载的 Verilog 网表 |
| `-timing <path>` | 无 | 启动时自动加载的时序报告 |
| `-module <name>` | 无 | 启动后默认打开的模块名 |
| `-provider <url>` | 无 | 连接已启动的回环 Provider。Python 对应 `shell.start_gui(provider=url)` |
| `-focus <name>` | 无 | 启动后聚焦指定对象 |
| `-replace 0\|1` | `0` | `0`：同一 Shell 重复调用时校验 PID 并**复用已有存活会话**；`1`：按身份安全关闭旧会话并重启 |
| `-headless auto\|0\|1` | `auto` | `auto` 自动检测 `$SSH_CONNECTION`、`$SSH_TTY` 或 Linux 无 `$DISPLAY`：无桌面时强制 `--no-open` 并仅打印 `Open workbench: <pairUrl>` |

**生命周期保障**：
- 自动附加 `--port 0`（操作系统分配空闲端口，同机多开 Shell 零冲突）与 `--parent-death`（EDA Shell 正常退出或异常崩溃时，后台 `ngb` 自动终止并清理私有凭据目录，不留僵尸进程）。
- 若启动失败或 10 秒内未收到 `ready` JSON，会按身份校验清理本次拉起的子进程并向上抛出结构化 Tcl 错误（带 `-errorcode {NGB START_...}`）。

### 从层次网表查看实例的真实时序

在 Linux 上用 Tcl 打开保留层次的 Yosys 门级网表。先准备对应的标准单元库、所有用到的宏库和可信的 SDC。OpenSTA 会执行 SDC 中的 Tcl 命令。下例使用 `bp_quad`，路径按本机环境设置。运行依赖和结构网表支持范围见 [Tcl 启动说明](../../tools/eda/README.md#从原始层次网表启动)。

```tcl
source tools/eda/ngb.tcl
::ngb::ExportShellCommands
set lib $::env(NGB_LARGE_LIBERTY)
set libs [list $lib {*}[lsort [glob -directory [file dirname $lib] fakeram45_*.lib]]]
gui_start -binary $::env(NGB_LARGE_LAUNCHER) -hierarchy $::env(NGB_LARGE_NETLIST) \
    -module bsg_chip -liberty $libs -sdc $::env(NGB_LARGE_SDC) -sta $::env(NGB_LARGE_STA)
::ngb::HierarchyStatus
```

桌面首次启动时，浏览器可在 Shell 读目录期间打开。没有已恢复的设计时，画布保持空白，等待数据超过 180 毫秒后显示和导入网表、画图相同的加载框。`Shell · Indexing hierarchy` 表示正在建立结构索引，`Shell · Preparing timing` 表示时序还在计算。两者并行时先显示索引。

后台等待约 2 秒后，加载框改用时钟和已用秒数。它不拦截点击，可以继续平移、缩放和选择实例。主动切换模块、画图或按 **Refresh timing** 时，加载框优先显示当前操作，按 **Cancel** 可保留原图。数据就绪或加载失败时提示自动收起。

SSH 默认无界面模式和 `-replace 1` 会先验证目录，再提供配对地址。打开页面后可看到仍在进行的任务。

1. 在 **Navigator → Hierarchy** 展开目录，点击 **Overview** 看层次图。后台并行建索引和运行全设计 OpenSTA。`::ngb::HierarchyStatus` 返回 `indexed` 后，即可用 `gui_open_module bsg_tag_client_width_p9_default_p0` 打开定义，选择 Whole 看内部连接。大模块用搜索和 Focused 局部图。
2. 单独的子模块定义可能对应多个物理实例。要看实际时序，在目录选择 `btc_bp`，等状态变成 `ready`。当前实例的标注会自动出现。点选 `_14_`，在 **Timing** 查看 Q 的 Arrival、Required 和 Slack。换到 `btc_host`，Q 的 Slack 会随实际时钟与负载变化。
3. 回到层次目录，分别点两个实例旁的 **A** 和 **B**，再按 **Compare instances**。两侧标题显示完整路径。退出 Compare 后，把已选的 B 实例改选为 A 即可对调。可在不同父层下选取实例。通过 Tcl 复核左图可执行 `::ngb::Cmd [::ngb::CurrentState] --side A inspect show cell:_14_ --tab timing`，右图改用 `--side B`。
4. 已手动导入的报告优先保留。使用 **Refresh timing** 将当前视图切回在线时序。`gui_stop` 释放此会话的临时数据库和 STA 进程。

这里显示模块内可约束的直属叶单元引脚最差 setup 时序，单位 ns。每个实例最多查询 16,384 个物理引脚。无约束的引脚、层次边界端口与未绑定到顶层的定义可能没有值。此入口尚不提供 hold 和完整路径报告。修改网表或约束后用 `-replace 1` 重新启动以重建当前快照。

### 3. Shell → GUI：命令行直接操作画布

浏览器打开终端打印的 `pairUrl` 完成配对后，直接在 EDA Shell 中执行：

```tcl
# 切换模块
gui_open_module u_alu -wait

# 聚焦某个实例或线网，并指定前向/后向深度
gui_focus u_add0 -fanin 2 -fanout 3 -wait

# 抽取路径原理图（支持 -cross_hier 穿透子模块边界！）
gui_show_path -from {in_a in_b} -to {out_y} -cross_hier -wait

# 重新加载最新时序报告
gui_load_timing ./work/eco_setup.rpt
```

如需调用未包在 7 个快捷命令中的其余 180+ 条工作台命令（如切换 `Hierarchy Overview`、开启 Compare、切换 Canvas 2D 渲染器），直接使用 `::ngb::Cmd` 搭配 `[::ngb::CurrentState]`：

```tcl
set st [::ngb::CurrentState]
::ngb::Cmd $st view mode hierarchy-overview
::ngb::Cmd $st display renderer canvas
::ngb::Cmd $st design add ./work/sub_macros.v
```

> 底层参数传输采用 UTF-8 十六进制 `--argv-stdin` 编码，支持含空格、反斜杠、方括号与转义标识符的对象名，不经过 Shell 展开。

### 4. GUI → Shell（方式一）：主动拉取当前选中对象

在浏览器里点选单元、线网、端口或总线区间后，在 EDA Shell 里直接读取：

```tcl
# 按类型过滤（instance / net / port），返回规范对象名列表
set cells [gui_get_selection -type instance]
if {[llength $cells]} {
    puts "Selected instance: $cells"
    # 衔接 EDA Shell 自身分析命令，例如：
    # report_timing -through $cells
}

# 读取完整原始回执（含 documentId / documentRevision / module / occurrencePath / side / signalSpan）
set fullReceipt [gui_get_selection -raw]
```

### 5. GUI → Shell（方式二）：SSE 实时选区推送（`::ngb::OnSelection`）

若希望工程师在画布里**每点选一个对象，EDA Shell 自动响应**，无需反复敲 `gui_get_selection`，可注册非阻塞 SSE 回调：

```tcl
proc on_gui_select {event} {
    set ref [dict get $event objectRef]
    if {$ref eq ""} {
        puts "\[NGB\] Selection cleared"
        return
    }
    set kind   [dict get $ref kind]
    set mod    [dict get $ref unitId]
    set local  [dict get $ref localId]
    set side   [dict get $event side]
    set rev    [dict get $event documentRevision]
    set path   [expr {[dict exists $ref occurrencePath] ? [join [dict get $ref occurrencePath] "/"] : ""}]
    puts "\[NGB rev=$rev side=$side\] $kind $local @ $mod ($path)"
}

# 订阅（要求目标会话由 gui_start / StartGui 启动，从而持有本机端口与会话令牌）
set st [::ngb::CurrentState]
::ngb::OnSelection $st on_gui_select

# 取消订阅并释放本机 socket
# ::ngb::OffSelection $st
```

**机制说明**：
- 基于 Tcl 原生非阻塞 `socket -async 127.0.0.1` + `fileevent readable`，**不阻塞交互式提示符**。
- 只推送已提交的选区变化（前端经过去抖合并，绝不推送高频鼠标悬停）；断线自动携带 `Last-Event-ID` 补发并去重。
- 业务回调内部若抛错会被隔离并记录诊断，不会把 SSE 连接打挂。
- 结束会话时调用 `gui_stop` 自动释放通道并安全关闭服务。

---

## 11.4 Python Shell ↔ NGB 完整用法（`tools/eda/ngb_shell.py`）

[`tools/eda/ngb_shell.py`](../../tools/eda/ngb_shell.py) 为纯 Python 3 标准库实现（零三方依赖），适合 Python 驱动的自研综合、验证或回归框架。

### 1. 基础启动与控制闭环

```python
import sys
sys.path.insert(0, "/path/to/tools/eda")
from ngb_shell import Shell, ShellError

shell = Shell(binary="/opt/eda/bin/ngb")  # state 默认自动生成在 $TMPDIR/ngb-$USER-$PID.state

try:
    url = shell.start_gui(
        netlist="./work/top.v",
        timing="./work/setup.rpt",
        module="top",
        headless="auto",   # SSH/无 DISPLAY 自动 --no-open
        replace=False,
    )
    print("请在浏览器打开:", url)

    input("浏览器完成配对并加载设计后，按回车继续")
    shell.gui_open_module("u_alu", async_mode=False)
    shell.gui_focus("u_add0", fanin=2, fanout=3, async_mode=False)
    shell.gui_show_path(starts=["in_a"], ends=["out_y"], async_mode=False)
    shell.gui_load_timing("./work/eco_setup.rpt")

    # 主动拉取当前选区
    cells = shell.gui_get_selection(type="instance")
    raw = shell.gui_get_selection(raw=True)
    print("Selected:", cells, raw["result"]["selection"])
except ShellError as err:
    print(f"NGB error [{err.operation}/{err.code}]: {err}")
finally:
    shell.gui_stop()
```

### 2. 在 EDA 主线程中异步导航

`gui_open_module`、`gui_focus`、`gui_show_path` 默认在 Broker 受理时返回请求 ID。同一页、同一侧的新导航会取代旧导航。受理只说明请求已经排入队列，最终结果见 `job.completed`、`job.cancelled`、`job.failed`。打开模块后若下一条命令依赖该模块，请等待完成事件再发。已有批处理可用 `NGB_SHELL_WAIT=1`，或在单次调用加 Tcl `-wait`、Python `async_mode=False`。Python 的 `supersede=False` 可在异步模式保留排队顺序。

```tcl
set st [::ngb::CurrentState]
proc gui_event {e} { puts [dict get $e type] }
::ngb::OnPage $st gui_event
::ngb::OnJob $st gui_event
::ngb::OnSelection $st on_gui_select
# 浏览器尚未配对时，保留最新导航意图。路径段保持原样。
set req [gui_focus u_add0 -occurrence {cpu0 alu} -fanin 2 -fanout 2 -deferred]
set names [gui_get_selection -cached]
# 仅在不持写锁且工具仍可响应查询的批处理环境中等待
set result [::ngb::WaitJob $req 60000]
::ngb::OffPage $st
::ngb::OffJob $st
::ngb::OffSelection $st
```

```python
# 在已启动的 shell 会话内执行
from queue import Queue
events = Queue()
shell.on_page(events.put)
shell.on_job(events.put)
shell.on_selection(events.put)
request_id = shell.gui_show_path(starts=["in_a"], ends=["out_y"],
                                 cross_hier=True, deferred=True)
latest = shell.gui_get_selection(cached=True, raw=True)
# 批处理可使用 shell.wait_job(request_id, timeout_ms=60000)
# 在不再接收事件时调用 shell.close_events()，gui_stop() 也会清理
```

- 未配对时加 `-deferred` 或 `deferred=True`，只保留最新一次导航，最长 120 秒且总参数不超过 64 KiB。配对并完成文档初始化后自动领取。依赖现有草稿的操作、文件输入和写操作仍须等目标页上线。
- 一次聚焦同时设置根和深度。一次路径请求提交两端，支持 `-through` 或 `through=[...]`，有序途经点需要后端支持。跨层端点推荐使用查询返回的规范引用。转义对象名中的斜线不代表层次分隔符。
- 托管会话通过本机回环直接提交。Tcl 仅用 `::ngb::Connect` 连接状态文件时，`::ngb::FastCmd` 退回原有命令管道。Python 使用标准库 HTTP 客户端。遇到重定向或损坏回执会拒绝处理，不自动重投。Tcl 检查 `-errorcode {NGB INVALID_RECEIPT}`，Python 检查 `ShellError.operation` 与 `code`。
- 事件共用一个连接。重连使用 `Last-Event-ID` 补发并去重。缓存只记录已接收事件，断线或页面上下文改变后可能为空。需要当前选区时去掉 `-cached`。Tcl 需服务事件循环。Python 回调在后台线程运行，建议只向队列投递，并在工具允许的线程处理。可读 `shell.event_error` 诊断连接或回调错误。
- **持有数据库写锁时禁止同步等待 GUI**。在安全点原子发布只读快照，HTTP 读线程只访问已发布版本。单线程工具无法提供快照时，立即返回 `PROVIDER_BUSY` 与重试间隔。支持状态事件的 Provider 在 pass 开始和结束发布忙态变化，提交后再通知新 revision。浏览器保留原画布，检查时序是否标记 Stale 后显式 Refresh。

---

## 11.5 三套典型工程实战闭环

### 实战 A：Linux SSH 无桌面服务器一键看图

1. 通过 VS Code Remote-SSH / Cursor / MobaXterm 或 `ssh -L` 登录远程计算节点，进入你的 EDA Shell。
2. 执行 `gui_start -binary /opt/eda/bin/ngb -netlist ./run/top.v`。
3. 脚本检测到 `$SSH_CONNECTION`，自动附加 `--no-open` 并在终端打印 `Open workbench: http://127.0.0.1:43210/?...#ngb=...`。
4. 确认监听端口已转发，在本地浏览器打开完整配对链接。画布由本地浏览器绘制，无需 X11 转发。

### 实战 B：画布选点 → Shell 查时序 / 做分析

```tcl
# 场景 1：按需拉取（最像 DC Shell）
set insts [gui_get_selection -type instance]
set nets  [gui_get_selection -type net]
# 将 $insts / $nets 交给内部 EDA Shell 命令，如 report_timing -through $insts

# 场景 2：持续监听（点哪里，Shell 自动打印哪里）
::ngb::OnSelection [::ngb::CurrentState] [list apply {{ev} {
    set ref [dict get $ev objectRef]
    if {$ref ne ""} {
        puts "Clicked [dict get $ref kind]: [dict get $ref localId] in [dict get $ref unitId]"
    }
}}]
```

### 实战 C：不落盘 Live Data Provider + 双向选区回传（Yosys 公开示例）

仓库的 [`examples/yosys_adapter/`](../../examples/yosys_adapter/README.md) 提供了完整可运行的参考闭环：

1. 启动内存 Provider（通过环境变量传递令牌，绝不写入命令行）：
   ```bash
   export NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
   python3 -B examples/yosys_adapter/yosys_provider.py \
     --yosys /path/to/yosys --rtl examples/yosys_adapter/edge_cases.v --top adapter_top
   ```
2. 在继承相同 token 的 Tcl 环境中执行 `gui_start -binary /path/to/ngb -provider http://127.0.0.1:<port>`，将端口换成 Provider 输出的实际值。
3. 要把点选回传给 Yosys，Tcl 需持有 Provider 的控制管道。单独在终端运行第 1 步只启动数据服务。可直接使用下方的 `qa_init` 练习，它会启动自己的进程并接好 [`selection_bridge.tcl`](../../examples/yosys_adapter/selection_bridge.tcl)。当前版本的源对象可交给 Yosys 执行 `select` / `stat`。展示用的 Join/Split 会跳过，历史侧选区不能改动当前设计。
4. 综合步骤提交后，`revision.changed` 提示有新版本。点击底部 Live 状态栏的 **Snapshots** 比较两个仍保留的版本，或点击 **Refresh design** 切换到新版。此示例仅提供结构数据，时序过期和 Slack 差值需要另接 STA 来源。

#### 大图上怎样避免两边互等

在仓库根目录按上面的方式设置 `NGB_PROVIDER_TOKEN`，打开一个新的交互式 `tclsh`，逐段执行下列示例。这里的 [QA 助手](../../examples/yosys_adapter/qa_scenario/README.md) 已把启动 Provider、启动 NGB 和订阅选区合在 `qa_init` 里，整个会话只调用一次。

```tcl
source examples/yosys_adapter/qa_scenario/run_qa_commands.tcl
qa_init /path/to/yosys [file normalize ./ngb] examples/yosys_adapter/qa_scenario/soc_opt_demo_large.v
# 用返回的配对链接打开页面。Shell 端可独立推进综合。
qa_stage1_hierarchy
qa_stage2_proc
qa_stage3_opt
qa_stage4_techmap
qa_stage4_abc_clean

# 页面提示 rev 6 可用后，点 Refresh design。显示 rev 6 后再发画布命令。
qa_open_core
set job [dict get [::ngb::Cmd $::qa_state_file --timeout 90000 --async view whole] requestId]
clock milliseconds
# 可以继续做独立工作。需要 Whole 结果时再等这个请求。
::ngb::Cmd $::qa_state_file --timeout 90000 job wait $job

# 异步继续综合。在浏览器中仍可平移、缩放 rev 6。
set ticket [qa_pass opt 0 1]
clock milliseconds
qa_wait_owner $ticket
# 看新版时再点 Refresh design。核对 displayed rev 7 后操作新版对象。
# 会话结束时执行
qa_cleanup
```

三个时刻各有用途。拿到请求号表示可以继续输入，收到综合回执表示该次操作已结束，页面显示目标版本才可以依赖这版图。若 `job wait` 返回非 `committed` 状态，先检查该请求的诊断。只查局部逻辑时可直接搜索并聚焦，省去 Whole 的等待。

画布点选经 SSE 主动回传。自定义 Tcl 驱动需让事件循环持续处理 `fileevent`，例如使用 [在线测试驱动](../../tests/e2e/yosys_online_shell.tcl) 的 `vwait`。回调只校验来源并转发，避免在里面等待 GUI。需要 Yosys 结果时按本次请求号核对回执，不能直接使用上次的 `LastSelectionReceipt`。遇到清空、版本或页面变化时重新选取，历史侧选区不能写入当前设计。

---

## 11.6 安全边界与常见故障排查

- **安全边界**：
  - `ngb.tcl` 与 `ngb_shell.py` 依赖 `127.0.0.1` 配对地址。由 Shell 托管启动时请保留默认 IPv4 回环设置，避免继承 IDE 任务中的 `BIND_HOST`。
  - 两个客户端均拦截以 `<`、`>`、`2>`、`|`、`&` 开头的路径参数，防止 Tcl 管道重定向注入。
  - `--provider` 仅接受本机回环 HTTP 地址与端口。上游令牌通过 `NGB_PROVIDER_TOKEN` 或启动器的 `--provider-token-fd N` 传入，与浏览器配对凭证分开。不要将令牌写入 URL、命令参数或日志。
- **常见报错速查**：
  - `NGB NO_CONNECTION`（`Start a GUI session with gui_start first`）：尚未调用 `gui_start`，或已调用 `gui_stop`。
  - `NGB EVENT_SESSION_REQUIRED`（`OnSelection requires a session managed by StartGui`）：`OnSelection` 需要从 `StartGui` 记录的 `pairUrl` 读取本机端口与会话令牌，不能仅靠无令牌的 `Connect` 订阅。
  - 端口转发后浏览器提示无法连接：核对本地转发端口是否与 `pairUrl` 端口一致（若映射为本地其他端口，仅替换 URL 中的端口号，**保留路径、查询参数和 `#` 后的完整授权片段**）。
  - Shell 异常强杀后残留旧状态文件：先用 `ngb status --state-file <state>` 确认进程已退出，再使用 `gui_start -replace 1` 或清理失效状态文件后重连。
