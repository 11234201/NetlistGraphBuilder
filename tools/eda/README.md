# EDA Tcl 集成辅助脚本（`tools/eda/`）

在 **Tcl 8.5+** 环境中加载 `ngb.tcl`，即可通过 `::ngb::Start binary stateFile ?option value ...?` 拉起本地网表预览服务：

- **启动与就绪等待**：`::ngb::Start` 会在后台保持非阻塞管道，最多等待 10 秒直至读取到合法的 `ready` 消息后才返回 `http://127.0.0.1:<port>/...` 访问地址；默认自动启用 `--parent-death`、`--port 0` 与 `--no-open`，并支持 `--browse-root` 等启动参数。
- **远程工作台命令控制**：使用 `::ngb::Connect launcherArgv stateFile` 连接运行中的服务（支持 Linux `ngb`、Node、Python 与 Windows 启动器），随后通过 `::ngb::Cmd stateFile ?--page p1? <command> ?args...?` 执行 185 条工作台命令（含网表/时序追加、同页多份 AIG 切换、AIG `.level` 导入、Compare 控制、Show Path 与结构分析查询），直接返回 UTF-8 Tcl 字典回执。
- **状态查询与关闭**：使用 `::ngb::Status binary stateFile` 查询会话状态，使用 `::ngb::Stop binary stateFile` 安全停止服务；所有底层错误均会向宿主 EDA 解释器真实抛出，绝不静默吞错。
- **诊断分流**：启动器的日志转发到宿主 `stderr`，不混入 `ready` 或状态返回值。`Status` / `Stop` 依据子进程退出状态传播失败，避免 Tcl 将成功命令的诊断输出误判为失败；终端日志文件位置见 [用户指南](../../docs/USER_GUIDE.md)。
- **零外部依赖与安全边界**：无需安装第三方 `Tcllib`，不经过 Shell 字符串拼接，也不直接强杀 Tcl 管道 PID；完整支持包含空格或中文（Unicode）字符的文件路径，并显式拦截以 Tcl 管道/重定向字符（`<`、`>`、`|`、`&`）开头的非法参数值。
- **会话防冲突**：当目标 `stateFile` 对应会话已存在时，脚本会拒绝隐式覆盖；请通过 `::ngb::Status` / `::ngb::Stop` 或原生 CLI 显式检查并关闭旧会话。

关于安装路径定制、完整参数语义与远程端口转发说明，请参阅 [Linux 单文件启动器与 EDA/Tcl 集成指南](../../docs/LINUX_SINGLE_FILE_LAUNCHER.md)。

关于 `::ngb::StartGui`、7 条 DC 风格快捷命令、`::ngb::OnSelection` SSE 实时选区推送以及 Python 封装 `ngb_shell.py` 的完整实战指南，请参阅 [11. Tcl / Python Shell ↔ NGB 双向联动完整指南](../../docs/guide/11-shell-bidirectional-workflow.md)。

需要在 EDA shell 中直接执行打开、选择、聚焦和路径查询时，按 [第 8 章](../../docs/guide/08-remote-workbench-and-eda.md) 配置快捷接口。该章也给出 `display renderer`、层次概览和跨层路径的可跟做命令；目标页面的 Debug 编辑能力仍须通过 URL 显式开启。

## 从原始层次网表启动

在 Linux 完整仓或交接包中使用 `tools/eda/ngb.tcl`。此方式需要本机 Node 24、Python 3 和 SQLite 支持。有时序约束时还需要能运行随附 Tcl 脚本的 OpenSTA。下例使用已综合并保留层次的命名引脚网表、对应的工艺与宏单元 Liberty 以及受信任的 SDC。SDC 会由 OpenSTA 作为脚本执行。

```tcl
source tools/eda/ngb.tcl
set libs [list ./lib/typical.lib {*}[glob ./lib/ram*.lib]]
::ngb::gui_start -binary ./ngb -hierarchy ./mapped.v -module chip \
    -liberty $libs -sdc ./setup.sdc -sta /opt/opensta/bin/sta
set state [::ngb::HierarchyStatus]
puts [dict get $state phase]
```

在 Yosys 的 Tcl 环境里，也可以先用 `yosys write_verilog -noattr -noexpr ./mapped.v` 导出当前完成标准单元映射、保留层次的设计，再执行上述启动命令。浏览期间保持这个 Shell 运行。会话对应启动时的文件快照，后续综合操作不会修改这次分析。

仅查结构时省去 `-sdc` 和 `-sta`。后台进程同时启动索引和时序分析。首次桌面启动会提前打开页面，加载框从等候 Shell 数据切换到索引、时序准备。`gui_start` 仍须在 30 秒内通过目录验证才返回成功。无界面模式与 `-replace 1` 保留先验证再启动的顺序。

打开配对页面后即可进入层次概览。稍后再次执行 `::ngb::HierarchyStatus`，查看当前阶段和耗时。无参数的 `::ngb::gui_start` 复用已有会话。已有窗口时再次指定 `-hierarchy` 会返回 `NGB SESSION_RUNNING`，切换输入时先 `::ngb::gui_stop` 或显式指定 `-replace 1`。停止后自动释放本次私有索引与分析进程。

| 阶段 | 可用操作 |
| --- | --- |
| `directory` | 展开层次、打开 Overview。索引器已核对顶层和层次计数 |
| `indexed` | 按名称搜索、查看选定模块或实例、追踪模块内局部逻辑。完整索引耗时见 `indexMs` |
| `ready` | 已配置的分析工作已完成。有 SDC 时核对 `timing` 中的运行标识、时钟数和全设计最差 setup slack。沿层次进入实际实例以查询本次分析对应的引脚时序 |
| `failed` | 读取 `code` 并检查 `hierarchy-provider` 终端日志。启动前失败直接返回 Tcl 错误。已成功解析的目录仍可供核查 |

支持 Yosys `write_verilog -noattr -noexpr` 风格的结构子集。当前索引使用命名引脚、模块端口方向和标量连接，保留实例名中的转义字符。查看 `boundaries` 以检查未投影的 assign、常量、复合连接及未知方向。Whole 查询最多 2,048 个单元、16,384 个引脚，更大模块用搜索及局部逻辑锥。时序由 OpenSTA 读取原始网表和约束后计算，未约束的引脚可能没有有效数值。
