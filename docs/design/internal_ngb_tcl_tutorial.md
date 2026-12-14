# 把内部 EDA 工具的 Tcl Shell 接到 NGB

目标是让工程师在同一个 Shell 中发起导航、接收画布选区并查询当前设计。本文用三个练习拆开排障。先用文件核对 Tcl 和浏览器，再让 Tcl 驱动[最小 C++ 宿主](internal_ngb_plugin_tutorial.md)，最后接真实 Yosys。内部仓实施顺序、反例和验收见 [T0–T7 计划](../plans/internal_ngb_tcl_ai_implementation.md)，整包入口见[统一交接说明](internal_ngb_handoff.md)。

## 1. 先认清各进程的职责

```text
工具主线程  ──读 DesignDB、发布版本──→ C++ Provider
                                           ↑ 只读 RPC，版本事件 ↓
工具 Tcl    ──工作台命令、等待回执──→  本机 ngb 启动器  ←→ 已配对浏览器
            ←──页面、作业、选区事件──
    ↓ 通过来源校验，在工具允许的线程执行
当前版本对象查询或用户授权的选择操作
```

- **发布数据**用 Provider 的回环端口和 `NGB_PROVIDER_TOKEN`。启动器代理查询。版本事件告诉页面有新快照，页面可继续显示旧快照。
- **操作工作台**用 [ngb.tcl](../../tools/eda/ngb.tcl) 管理启动器、状态文件和浏览器配对。命令有独立的请求 ID。画布选区经工作台的事件流（SSE）回到 Tcl。两个端口、两种凭据、两条事件流分别管理。SSH 只转发工作台端口，步骤见[远程工作台](../guide/08-remote-workbench-and-eda.md)。
- **查询或改变宿主选区**需要宿主自己的入口。C++ 参考插件公开的四条宿主命令是启动、发布、状态和停止。选择适配由工具一侧提供。切勿把 GUI 文本拼进 Tcl 脚本、Yosys 命令、Shell 管道或通配查询，也不要给 Provider 新增执行命令的 RPC。

## 2. 练习一 · 从文件到双向操作

### 2.1 准备独立会话

在解压目录或 NGB 源码根目录打开专用 Linux Bash。需要 Tcl 8.5+、CMake、C++17 编译器、gzip、Python 3 和浏览器。用已验证的 Linux 单文件 `ngb` 时，可略过构建两行，改用其绝对路径设置 `NGB_NATIVE_BINARY`。下文文件只含公开练习数据。脚本与启动器应取自同一版本，安装路径见 [Linux 指南](../LINUX_SINGLE_FILE_LAUNCHER.md)。

```bash
set +x
set -e
umask 077
mkdir -p dc_runs
cmake -S native -B dc_runs/ngb_native -DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_TESTS=ON
cmake --build dc_runs/ngb_native -j2
export NGB_NATIVE_BINARY="$PWD/dc_runs/ngb_native/ngb"
test -x "$NGB_NATIVE_BINARY"
command -v tclsh
NGB_LAB=$(mktemp -d "$PWD/dc_runs/tcl_lab.XXXXXXXX")
export NGB_LAB
export NGB_LOG_DIR="$NGB_LAB/logs"
cat >"$NGB_LAB/demo.v" <<'RTL'
module top(input a, b, output z, other_y);
  BUF \u_sub#0  (.A(a), .Z(z));
  BUF other_branch (.A(b), .Z(other_y));
endmodule
module other(input b, output c);
  BUF peer_gate(.A(b), .Z(c));
endmodule
RTL
printf '@module top\npoint at rt slack\na 2 1 -1\n' >"$NGB_LAB/demo.rpt"
tclsh
```

任一步失败停下处理，不要沿用空的临时路径。以下 Tcl 片段在同一个交互式解释器中分段执行。生产 Shell 的初始化脚本可用下方的加载保护，脚本路径改为受信任的安装路径。重复 `source` 会重置脚本内的会话表。宿主命令名可能冲突，前两个练习使用命名空间。若确定没有冲突，可显式执行 `::ngb::ExportShellCommands` 导出七条快捷命令。

```tcl
if {![llength [info commands ::ngb::StartGui]]} {
    source [file normalize tools/eda/ngb.tcl]
}
::ngb::gui_start -binary $::env(NGB_NATIVE_BINARY) -headless 1 \
    -state [file join $::env(NGB_LAB) file.state] \
    -netlist [file join $::env(NGB_LAB) demo.v] -module top
set st [::ngb::CurrentState]
```

在自己的浏览器打开 `Open workbench` 显示的完整 URL。它含配对凭据，终端输出不得直接录入共享日志、截图或 AI 对话。等待页面显示 `top` 和两个 BUF。启动器就绪只说明 HTTP 已启动。执行下一段时本次练习只开一页。

### 2.2 从 Shell 操作浏览器

```tcl
proc require_commit {reply} {
    if {[dict get $reply status] ne "committed"} {error "Expected committed"}
}
::ngb::Cmd $st pages
require_commit [::ngb::gui_open_module other -wait]
require_commit [::ngb::gui_open_module top -wait]
set job [::ngb::gui_focus {u_sub#0} -fanin 1 -fanout 2 -async]
set reply [::ngb::WaitJob $job 60000 $st]
require_commit $reply
if {[dict get $reply result fanout] != 2} {error "Unexpected depth"}
require_commit [::ngb::gui_open_module top -wait]
```

应先出现 `other` 的 `peer_gate`，再返回 `top` 并聚焦 `u_sub#0`，最后回到整个模块。这里 `-async` 只交回请求号。依赖上一结果的命令应先查终态，`partial` 需另查截断与告警。交互导航默认异步，新的同目标导航可能取代旧请求。批处理可显式加 `-wait`。在 DB 写锁内不要等待浏览器。

### 2.3 从浏览器点回 Shell

下例只等一次非空事件。先执行代码，看到提示后在 30 秒内单击 `u_sub#0` 实例。若对象已选中，先清空选区。计时器只为结束手工等待。它与自动化时限无关。

```tcl
proc lab_selected {event} {
    if {$::lab_wake eq "waiting" && [dict get $event objectRef] ne ""} {
        set ::lab_event $event
        set ::lab_wake selected
    }
}
proc lab_click {state} {
    set ::lab_wake waiting
    ::ngb::OnSelection $state lab_selected
    set timer [after 30000 {set ::lab_wake timeout}]
    puts "Click the requested cell now"
    flush stdout
    vwait ::lab_wake
    after cancel $timer
    if {$::lab_wake ne "selected"} {error "No new selection event"}
    return $::lab_event
}
set ev [lab_click $st]
puts [list [dict get $ev pageId] [dict get $ev objectRef localId]]
set fresh [::ngb::gui_get_selection -raw]
if {[dict get $fresh result selection name] ne {u_sub#0}} {error "Wrong instance"}
if {[::ngb::gui_get_selection -type port] ne {}} {error "Wrong selection kind"}
::ngb::OffSelection $st
```

`gui_get_selection -raw` 返回工作台回执，选区在 `result selection`。加 `-cached -raw` 后得到最近一次事件，入口是 `objectRef`，缓存也可能为空。普通 `-type instance|net|port` 返回空列表或一个名字。请另行定义内部工具的多选集合语义，避免把这个单对象接口当成多选快照。显示节点 ID 与规范名可能不同，练习中的节点 ID 为 `cell:u_sub_0`，实例名为 `u_sub#0`。

### 2.4 时序与错误恢复

```tcl
require_commit [::ngb::gui_load_timing [file join $::env(NGB_LAB) demo.rpt]]
set path [::ngb::gui_show_path -from {input:a} -to {output:z} -wait]
require_commit $path
if {[dict get $path result status] ne "complete"} {error "Expected a path"}
set before [dict get [::ngb::Cmd $st path draft] result]
set failed [catch {
    ::ngb::gui_show_path -from {input:a} -to {missing-port} -wait
} message opts]
if {!$failed || [dict get $opts -errorcode] ne {NGB ENDPOINT_NOT_FOUND}} {
    error "Expected endpoint rejection"
}
if {[dict get [::ngb::Cmd $st path draft] result] ne $before} {
    error "Failed query changed the draft"
}
require_commit [::ngb::gui_show_path -from {top/a} -to {top/z} -cross_hier -wait]
::ngb::gui_stop
```

继续练习二时保留该解释器和已定义的过程。只练文件模式时可在独立 `tclsh` 下执行 `exit`。

检查原路径在失败后仍可见，后续命令能成功。集成到宿主时由宿主管理退出。对照 [Tcl 浏览器回归](../../tests/e2e/ngb_tcl_shell_browser_e2e.mjs) 可进一步验证时序路径切换及挂载失败回滚。文件模式导入时序报告不证明已接入实时 STA。

## 3. 练习二 · 同一 Tcl 解释器启动 C++ 宿主和工作台

在另一个 Bash 中，从相同项目根目录执行 [C++ 教程](internal_ngb_plugin_tutorial.md) 的 2.1 和 2.2。编译后 `printf '%s\n' "$PWD/$b/DemoHost"` 取得绝对路径。此处由 Tcl 控制该程序，无需再执行 C++ 教程里的 `coproc` 或 Node 启动步骤。回到上一个 `tclsh`，替换第一行路径，保留前面定义的 `lab_click` 和 `lab_selected`。

### 3.1 启动并配对

```tcl
set demo [file normalize /replace/with/absolute/path/to/DemoHost]
if {![file executable $demo]} {error "Build DemoHost first"}
proc lab_token {} {
    set ::env(NGB_PROVIDER_TOKEN) [exec python3 -c {import secrets; print(secrets.token_hex(32))}]
    return
}
proc lab_ready {ch} {
    if {[gets $ch line] >= 0} {
        set ::lab_line $line
    } elseif {[eof $ch]} {
        set ::lab_line eof
    }
}
proc lab_revision {ch expected} {
    set ::lab_line {}
    fileevent $ch readable [list lab_ready $ch]
    set timer [after 10000 {set ::lab_line timeout}]
    vwait ::lab_line
    after cancel $timer
    fileevent $ch readable {}
    if {![regexp {^([0-9]+) ([0-9]+)$} $::lab_line -> port rev] ||
        $port < 1 || $port > 65535 || $rev != $expected} {
        error "Unexpected DemoHost reply"
    }
    return $port
}
lab_token
set ch [open [list | $demo 2>@ stderr] r+]
fconfigure $ch -buffering line -blocking 0 -encoding utf-8 -translation lf
set port [lab_revision $ch 1]
::ngb::gui_start -binary $::env(NGB_NATIVE_BINARY) -headless 1 \
    -state [file join $::env(NGB_LAB) live.state] \
    -provider "http://127.0.0.1:$port"
set st [::ngb::CurrentState]
```

这次临时令牌在独立练习解释器内生成。避免在 Tcl 提示符直接执行会回显令牌的赋值。内部工具应使用自己的凭据管理机制，在受信任的启动环境向宿主与本机代理提供同一上游令牌。避免覆盖已有工具会话的环境。不要把它放进 URL、参数或日志。

### 3.2 核对第一次选区和两次发布

等待 `displayed rev 1` 及 `a → u0 → y`。执行下段，在提示后单击 `u0`。本例限单页、Single、顶层模块。它仅检查公开样本的选区，正式宿主还要执行第 5 节的校验。

```tcl
proc lab_check {ev revision} {
    set scope [dict get $ev sourceScope]
    set src [dict get $scope reference]
    if {[dict get $ev documentRevision] ne $revision ||
        [dict get $scope sourceRevision] ne $revision ||
        [dict get $scope designId] ne "demo-session" ||
        [dict get $scope rootModuleName] ne "top" ||
        [dict get $scope moduleName] ne "top" ||
        [dict get $scope occurrencePath] ne {} ||
        [dict get $src canonicalId] ne "u0" ||
        [dict get $src kind] ne "cell"} {error "Wrong source"}
}
set first [lab_click $st]
lab_check $first 1
puts $ch reject
if {[lab_revision $ch 1] != $port} {error "Unexpected restart"}
puts $ch publish
if {[lab_revision $ch 2] != $port} {error "Unexpected restart"}
if {![catch {lab_check $first 2}]} {error "Old selection was accepted"}
```

第一条控制命令故意让捕获失败，预期一次 `OBJECT_NOT_FOUND`，已发布版本仍是 1。第二条真正提交版本 2。看到 `revision 2 available` 时先确认画布仍显示版本 1。点击 **Refresh design**，等待 `displayed rev 2`。检查同名 `u0` 已从 BUF 变为 INV。清空旧选区，运行下段并重新点击。同名对象如果不检查来源版本，就会把旧图操作误用到新设计。

```tcl
set second [lab_click $st]
lab_check $second 2
if {[dict get $second eventId] <= [dict get $first eventId]} {error "Replayed event"}
::ngb::OffSelection $st
::ngb::gui_stop
puts $ch stop
fconfigure $ch -blocking 1
close $ch
unset ::env(NGB_PROVIDER_TOKEN)
exit
```

此处的 `reject`、`publish` 和 `stop` 只存在于练习程序的标准输入。练习中断时也按上面的顺序释放已创建的资源。停止时若有错误，仍应继续清理其余资源，保留首个异常和各清理结果。生产代码需要有界的停止与回收机制，不照搬练习最后的阻塞式 `close`。

## 4. 练习三 · 在真实 Yosys 中区分两条联动路径

### 4.1 C++ 插件与宿主自己的 Tcl

按照 [C++ 插件构建说明](../../examples/yosys_adapter/cpp_plugin/README.md) 准备可加载模块、支持 Tcl 的同版 Yosys 和匹配 SDK。先验证 `help ngb_provider_start`。在项目根目录配置 `NGB_YOSYS_BINARY`、`NGB_YOSYS_PLUGIN`、`NGB_PLAYWRIGHT_MODULE` 和 `NGB_CHROME`，使用[统一交接说明](internal_ngb_handoff.md)中的工具路径。运行[真实插件与 Tcl 联调](../../tests/e2e/yosys_cpp_tcl_e2e.mjs)。

```bash
node tests/e2e/yosys_cpp_tcl_e2e.mjs "$PWD/dc_runs/ngb_native/ngb"
```

迁移时逐步跟踪以下边界。

1. 由 Yosys 主线程读取 RTL、执行 `hierarchy` 和 `proc`。调用 `ngb_provider_start -source-pass proc` 获取首次捕获。只解析就绪记录的回环地址、端口和 revision，校验范围后传给 `::ngb::gui_start -provider`。内部仓可直接从原生启动接口取得结构化结果。
2. Tcl 用已配对会话向浏览器发导航命令。真实点击返回后，[测试宿主](../../tests/e2e/yosys_cpp_shell.tcl)在工具侧按固定样本白名单映射到 Yosys 对象。用 `select -list` 独立检查 `adapter_top/u_left`，刷新后检查 `adapter_top/u_repeat`。内部仓换成当前 DB 的精确查询。一次 Tcl 回调成功不能证明目标工具已选中正确对象。
3. 后续 pass 真正完成后，由主线程显式 `ngb_provider_publish -source-pass opt`。该标签只记录来源。调用 publish 本身不执行优化。重放旧选区时要求拒绝，原生选择仍保持 `adapter_top/u_small`。宿主确认与工作台展示分别验收。
4. 先停订阅和 GUI，再 `ngb_provider_stop`。卸载插件前确认查询线程都已退出。不要把测试用的输入通道作为远程命令执行服务。

### 4.2 Python 参考适配器与独立 Tcl 控制管道

此项用[动态 QA 助手](../../examples/yosys_adapter/qa_scenario/README.md)学习如何让两个进程配合。它启动自己的 Python Provider 和 Yosys 子进程，无需加载上一节的 `.so`。使用新 Bash 和新解释器，先设置 Yosys 绝对路径。确保 `examples/yosys_adapter/start_provider_gui.sh` 在 Linux 下可执行。

```bash
set +x
umask 077
export NGB_NATIVE_BINARY="$PWD/dc_runs/ngb_native/ngb"
export NGB_PROVIDER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
tclsh
```

```tcl
source examples/yosys_adapter/qa_scenario/run_qa_commands.tcl
qa_init $::env(NGB_YOSYS_BINARY) $::env(NGB_NATIVE_BINARY)
# 在配对页面确认 rev 1
qa_stage1_hierarchy
qa_stage2_proc
# 刷新到 rev 3 后再进入 u_core
qa_open_core
qa_d1_load_timing before
qa_d3_wns_focus
# 已定位并选中 u_alu_lo。先清空，再在画布点击当前居中的 u_alu_lo
::ngb::Cmd $::qa_state_file selection clear
# 确认本次选区已回到宿主再继续
set ticket [qa_pass opt 0 1]
qa_wait_owner $ticket
# 等待 rev 4 可用，检查旧图仍可读，再刷新或比较
qa_cleanup
exit
```

在点击前后留出事件循环处理时间。若要自动证明点选到达目标，参照 [selection_bridge.tcl](../../examples/yosys_adapter/selection_bridge.tcl) 的 `Forward` 和 [owner_client.tcl](../../examples/yosys_adapter/owner_client.tcl) 的 `Send`，记录选区自己对应的 ticket，按本次 ticket 匹配 `control.completed` 或 `control.failed`。可在 `qa_init` 后用浏览器 QA 实现观察该过程。不能拿上一条 `LastSelectionReceipt` 或刚发出的 pass ticket 证明这次点选成功。

Python 示例由唯一读者在非阻塞管道按 ID 分发。真正的选择使用 `select -read` 和 `stat`，对有效位区间选择整条线并单列 `requestedSignalSpan`。不要假定目标工具有相同行为。演示报告无实时 STA 版本绑定。C++ 插件也不提供数值 STA、有序途经点或精确跨层 pin/bit 路径。迁移时按已验证能力开放对应入口。

## 5. 移植到自己的 EDA Shell

### 5.1 先接入启动和退出

从仓库中找到一个已注册的工具命令、一个读 DB 的命令和实际退出回调。核实 Tcl 版本、是否允许 `exec`、`open |`、回环 `socket`、`fileevent` 和定时器。受限解释器不应私自放开权限。必要时在受信任的外部辅助进程运行 Tcl，由工具提供有限的结构化桥接。

| 宿主时机 | 要执行的操作 | 完成标志 |
|---|---|---|
| 启动脚本 | 从受信目录一次性加载 `ngb.tcl`。注册本工具命令时保留命名空间 | 重复初始化不覆盖用户命令或现存会话 |
| 首次打开 | 在安全点捕获当前 DB。用本次 Provider 地址与独立 `-state` 执行 `gui_start` | 启动器就绪、指定页配对、首图显示与来源版本分别有证据 |
| 再次打开 | 同一 state 默认校验 PID 并复用存活会话。切换设计或 Provider 前核实会话归属 | 新启动参数不会自动替换旧会话。显式关闭自有旧会话后启新会话，或对确认归属的会话使用 `-replace 1` |
| 执行综合 | 写入前使旧选择绑定失效。写入结束后捕获、提交、通知 | 失败保留旧快照。若 DB 已变而发布失败，继续禁止旧图回选 |
| 刷新 | 对照页面 `design info` 的 `sourceRevision`、模块、根和 occurrence | 目标版真正显示后再允许对应版本的查询或选择 |
| 退出或卸载 | 禁止新任务，撤销订阅，释放自有页面服务，停止 Provider，回收线程和管道 | 旧回调不访问新解释器，重复清理安全，外部借用的服务保持可用 |

`::ngb::Connect [list $binary] $state` 适合接管已有命令通道，随后用 `::ngb::Cmd $state pages` 核对页号，并用 `::ngb::Cmd $state --page p1 design info` 明确指定目标页。单靠 Connect 没有配对凭据，不能订阅 `OnSelection`。快捷命令使用默认会话。并行操作多个设计要显式传 state 和页号，单独记录每个会话的所有者，禁止依赖“最后打开的页面”。

### 5.2 将内部对象映射为导航参数

假设目标工具提供类似 `get_cells` 和 `get_nets` 的查询，先查其真实返回类型。集合句柄、迭代器和 Tcl 字符串处理方式可能不同。不要把集合直接当作 Tcl 名字列表。内部适配层按下列步骤生成导航值。

1. 由 DB 所有线程在有效期内枚举，取得当前设计、版本、根模块、逐段实例路径、特化模块、对象类型、规范 ID、引脚或位区间。跨线程只传值。不同实例即使引用同一模块定义也要保留各自路径。
2. 打开相应模块或沿层次进入目标 occurrence。用 `design info` 核对作用域。转义名里的斜线是名字的一部分，不能用 `split $name /` 推导层次。精确查询出现多个候选时返回歧义。
3. 单对象聚焦使用 `::ngb::gui_focus $canonicalId -fanin 2 -fanout 2 -wait`。需要指定路径时附 `-occurrence $segments`，其中 `segments` 已是正确的 Tcl 列表。路径端点从当前模块的 `path find` 结果取唯一的带类型 key，批量传给 `-from`、`-to`，每组 1–32 个。用 `[list $key]` 保留空格和方括号。超过预算要明确报告，不能截掉部分位后称为完整路径。
4. 实时 STA 要匹配当前设计版本、运行上下文、时钟、corner 和路径。换版本后把旧结果标为过期。仅有文件时，用已验证作用域的报告演示 `gui_load_timing`。迁移参考 [QA 端点查找与时序绑定](../../examples/yosys_adapter/qa_scenario/run_qa_commands.tcl)。

### 5.3 收到选区后再做一次授权检查

`OnSelection` 的回调只校验消息格式、入队或更新快照，立即返回。处理器必须服务 Tcl 事件循环。独立练习用了有界 `vwait`，嵌入式工具需核实自己的事件泵，避免在回调、写锁或长事务中调用嵌套 `vwait`、`update` 或同步 GUI 命令。主线程长时间不让出控制权时，使用宿主已有的安全点或辅助进程。不可从后台线程直接调用解释器或读写私有 DB。

在真正执行的宿主安全点再次检查以下条件，任一失败就不改变已有选区。

| 证据 | 校验 |
|---|---|
| 当前会话与授权 | 受信配对、页号、活动侧、设计和文档一致。会话重启或重新订阅后旧队列作废。页面切换、清空或更新的事件应淘汰排队的旧操作 |
| 版本 | `documentRevision`、`sourceScope.sourceRevision`、已显示版本和当前可操作 DB 版本一致。拒绝历史侧、正在写入的 DB 和未发布的修改 |
| 层次 | `objectRef.documentId` 与 `sourceScope.documentId`、`objectRef.unitId` 与模块一致，根与逐段路径在当前 DB 中确实解析到同一模块实例 |
| 来源对象 | 从 `sourceScope.reference` 取 `kind`、`canonicalId`、`moduleName`、`occurrencePath`、`signalSpan` 及可用的 `terminalId`，检查方向、范围和唯一性。保留显示名与源 ID 的区别 |
| 无源对象 | 空 `objectRef` 表示清空。合法的空 `reference` 表示没有可回选的源对象，例如显示用 Join/Split。缺失来源证明时禁止按显示名猜测 |
| 执行与恢复 | 仅运行授权的固定操作，使用结构化参数。失败恢复原选区。以独立原生查询核对对象及数量，按请求 ID 回执。避免将程序性选中再次作为用户操作无限回送 |

`OnSelection`、`OnJob`、`OnPage` 可共用事件流。同一 state 上同一主题只保存一个回调，再注册会替换原回调。多个业务订阅者应共用一个分发函数。不要在已运行的 QA 桥上直接覆盖选区回调。停止时调用对应的 `OffSelection`、`OffJob` 和 `OffPage`，清空自己的队列。重连的 `Last-Event-ID` 只用于补发和去重，不能作为 DB 身份凭据。

### 5.4 诊断与复测

- 未见事件先检查配对、活动页、事件循环、订阅是否被覆盖，以及点击是否真的改变了选区。连接失败检查 `workbench.events / events.disconnected`，回调失败检查 `events.callback-failed`。
- 用 `catch {…} message opts` 保留错误选项。检查可用的 `-errorcode`、`-ngbreceipt`、`-ngbdetails` 和原始异常栈。拥有操作的边界记录一次有界脱敏诊断，向上传播使用 `return -options $opts $message`。禁止输出完整事件、命令参数、网表、配对 URL 或凭据。工作台侧核对同一请求的 Log 详情和 JSONL。
- 已入队的命令用原请求 ID 查状态。排队中可用 `job cancel`，执行中向原页面发 `activity cancel`，再查原任务终态。超时、断连或损坏回执时不自动重放。遇到 `PROVIDER_BUSY` 保留旧图，等到安全点再显式重试。完整命令见[工作台命令表](../plans/remote_workbench_commands.md)。

从根目录运行以下聚焦检查。浏览器测试另需可用的 Playwright 和 Chrome。传入实际原生 ELF，避免 SSE 测试因缺少环境变量而跳过原生分支。

```bash
export NGB_NATIVE_BINARY="$PWD/dc_runs/ngb_native/ngb"
python3 -B tests/e2e/ngb_tcl_shell_e2e.py "$NGB_NATIVE_BINARY"
python3 -B tests/e2e/selection_events_tcl_e2e.py
node tests/e2e/ngb_tcl_shell_browser_e2e.mjs "$NGB_NATIVE_BINARY"
```

这三项分别覆盖 Shell 生命周期、事件传输与重连、文件模式的浏览器导航和回读。完成集成还需第 4 节的真实插件与桥接验证、[内部 AI 计划](../plans/internal_ngb_tcl_ai_implementation.md)中的目标宿主反例以及本工具自己的回归。公开样本结果只证明参考路径。
