# 9. Process Log、终端日志、推荐工作流与常见问题

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[8. SSH 远程工作台、命令行启动器与 EDA/Tcl 集成](08-remote-workbench-and-eda.md)

本章介绍浏览器内 `Process Log` 与 `Diagnostics` 诊断抽屉、终端启动器磁盘日志与自动清理、六套典型工程推荐工作流，以及覆盖全功能的常见问题排查手册。

---

## 9.1 浏览器 Process Log 与 Diagnostics

底部状态栏右侧提供两个带计数的独立抽屉入口：

- **`Diagnostics`** 展示当前模块的解析结果、Liberty 语义冲突、AIG/BLIF 映射与布局降级等诊断。另有模块解析不完整时，点击状态栏的 `Parse warnings` 查看整个设计的告警计数与最多 8 条样本。
- **`Log`（Process Log）**：按 11 个处理阶段（`Phase`）记录运行轨迹与结构化错误：
  `Import`、`Parse`、`Timing`、`Graph`、`Layout`、`Render`、`Navigation`、`Export`、`Launcher`、`Persistence`、`Runtime`。

**面板控件与特性**：

- 按 `Level`（`Debug` / `Info` / `Warning` / `Error`）和 `Phase` 筛选。`Auto-scroll` 自动跟随最新条目，`Copy` 复制点击时的筛选结果，完成提示也按该次快照计数。`Clear` 清空内存记录。
- 原有筛选隐藏了新错误时，用 `Show new error hidden by filters` 定位并展开详情，再用 `Restore filters` 返回。错误自动展开抽屉时保留当前输入焦点和筛选。
- `Export` 将点击时符合筛选条件的记录导出为 `netlist-process-log.jsonl`。生成期间新增日志、改变筛选条件或清空列表都不会改变本次文件。可在导出活动条点击 `Cancel` 停止生成。
- 关闭 `Auto-scroll` 后可展开一条记录，后续日志到达时继续阅读。切换筛选时仍匹配的记录保留展开状态。被过滤、清空或超出容量的记录不保留展开状态。
- 用 `Enter` 或空格打开 `Log` 时，焦点进入 `Level` 筛选器。打开 `Diagnostics` 时，焦点进入关闭按钮。窄屏的 `Navigator` 和 `Inspector` 抽屉优先聚焦当前页签。可用 `Tab` 离开抽屉，后台错误自动展开日志时仍能继续输入。
- 在抽屉中按 `Esc` 会关闭抽屉并返回入口。菜单和搜索结果优先收起。如果还有其他抽屉，可以再按 `Esc` 逐层关闭。之后再按 `Esc` 才会取消正在进行的工作。
- **容量与脱敏**：页面内存中默认保留最近 **500 条**（相邻同任务渐进渲染进度自动合并）。失败条目的 `details` 保留原始错误名、调用栈、`cause`、操作上下文与源码位置，并递归过滤完整网表/时序/口令/token 等敏感字段，限制深度与大小。
- **归类规则**：
  - 要查明操作为何中止，筛选 `Level → Debug` 和 `Phase → Runtime`，按 `activityId` 核对操作、阶段和耗时。代码以 `.cancelled` 结尾表示取消，以 `.superseded` 结尾表示被后续操作取代。两者都不计入错误。
  - 会话或 `Cell Config` 读写失败归入 `Persistence`（连续自动保存失败仅报告一次，恢复后记录 `Session saving recovered`）；配置已保存但刷新视图失败归入 `Render`；SVG / Golden / Cell Config 生成或下载失败归入 `Export`。

### 显示切换失败时检查什么

切换 `Connections → Buses / Bits` 或 `Gate symbols` 需要准备相应图形与布线。若本次准备或挂载失败，保留此前已成功显示的工作区，控件恢复到已提交的值；取消或被后一次切换替代的请求不会再追加错误。此时先查看状态栏，再打开 `Log` 中对应失败条目的详情：

- 布局提供器失败可见 `operation=layout.provider`、`code=layout.provider-failed`；有降级机会时先记录降级，最终失败才表示本次切换未完成。
- 场景挂载失败可见 `operation=render.mount`、`code=render.mount-failed`。
- 显示切换的详情中核对 `setting`、拟切换的 `connectionMode` 或 `gateSymbolMode`、`view`、`documentId`、`requestId`、`jobId`（Compare 可为两侧 `jobs`）及 `outcome=retained-workspace`；`error` 保留原异常及可用的 stack / cause。

展开详情后，可用 `Copy` 或 `Export` 保存同一份脱敏内容。导出前把 `Level` 和 `Phase` 改为全部，避免只带走当前筛选出的部分记录。已配对页面也可从服务器独立 shell 检查和导出；页号、状态文件及输出路径换为现场值：

```bash
ngb cmd --state-file "$HOME/ngb.state" --page p1 --json log list --level error --phase all
ngb cmd --state-file "$HOME/ngb.state" --page p1 log filter --level all --phase all
ngb cmd --state-file "$HOME/ngb.state" --page p1 log export "$PWD/netlist-process-log.jsonl"
```

`log list` 返回每条记录的 `sequence`，可用 `log detail SEQUENCE` 打开指定条目的页面详情。`log export` 将 JSONL 写到服务器路径；同名文件默认保留，确认替换时才加 `--overwrite`。若要由浏览器下载，改用 `log export --download`。远程对象命令被拒绝时，还应保留回执中的 `error.code` 与 `requestId`，并用 `selection get` 核对原选区；例如不存在的区间返回 `OBJECT_NOT_FOUND`，仅供检查的区间不能用于 `net route`，会返回 `INVALID_ARGUMENT`。

---

## 9.2 终端与启动器磁盘日志

Bash 预览入口、Node、Python、Linux 单文件 `ngb` 与 Windows 离线启动器会自动将终端侧 JSONL 日志写入磁盘（与页面内存 `Process Log` 独立），用于排查启动、文件读取、HTTP 请求、状态文件与退出问题：

- **默认目录与自定义**：
  - Linux：`${XDG_STATE_HOME:-$HOME/.local/state}/netlist_graph_builder/logs`
  - Windows：`%LOCALAPPDATA%\netlist_graph_builder\logs`
  - 可通过环境变量 `NGB_LOG_DIR` 自定义目录；启动时的 `log.ready` 事件会指明路径。
- **文件命名与大小轮转**：每次启动生成 `<运行时>-<时间>-<PID>.run.jsonl`（全级别，普通 4xx 记为 `Warning`）与 `.error.jsonl`（仅 `Error`）。单文件默认约 **2 MiB** 轮转并保留一个 `.1` 备份，可通过 `NGB_LOG_MAX_BYTES`（`1024`–`67108864` 字节）调整。
- **自动过期清理（默认 14 天）**：启动时自动清理超过 14 天且同组文件全部过期、对应 PID 已退出的旧日志；可通过 `NGB_LOG_RETENTION_DAYS`（`1`–`3650` 天，`0` 关闭）调整。不递归子目录、不碰无关文件与符号链接，清理结果记入 `log.cleanup` / `log.cleanup_failed`。
- **脱敏与标准流隔离**：JSONL 字段包含 `time`、`level`、`runtime`、`pid`、`event`、`message` 等，绝不记录查询参数、请求正文或网表原文。正常请求仅写文件，启动/失败诊断同步至 `stderr`；日志目录不可写时告警一次并回退至 `stderr`，不影响服务启动与 `stdout` 单行 `ready` JSON 协议。

```bash
NGB_LOG_DIR="$PWD/dc_runs/launcher_logs" bash tools/start-preview.sh --port 0 --no-open
```

---

## 9.3 推荐工程工作流

### 1. 大型网表中快速定位并追踪目标单元

1. 导入网表（`> 500` 单元的模块自动进入 `Search-first`）。
2. 按 `/` 聚焦顶部搜索，输入目标实例或线网名并按 `Enter`，瞬间进入围绕该对象的 `Focused` 视图。
3. 在画布上方调整 `Fanin` / `Fanout` 深度。
4. 在 `Inspector → Connections` 中点击上下游驱动、负载或跨层 `Parent` 连接顺藤摸瓜；随时按 `F` 居中放大选中项。

### 2. 排查负 Slack 关键路径周边门级结构

1. 先导入 Verilog 网表，再导入配套 Timing 报告（或通过 `File → Open design…` 一同选中）。
2. 在 `Settings → Timing` 将 `Metric` 设为 `Worst Slack`，按需调整 `Threshold`（默认 `0.0`）。
3. 顶部搜索报告中的违例单元或端口进入 `Focused`（仅回溯驱动侧可将 `Fanout` 设为 `0`）。
4. 选中关键单元，在 `Inspector → Timing` 核对各引脚 `AT`、`RT`、`Slack` 与 `worst pin`；若缺时序，查看漏配原因并按需点击 `Log cell timing details`。

### 3. 补充未知标准单元定义并团队复用

1. 搜索或点击图中显示为 `BLACKBOX` 的未知原语单元。
2. 点击 Inspector 底部 `Edit cell type…`，核对自动预填的推断值并修正 `Gate kind` 与引脚方向。
3. 点击 `Save`，确认同类型实例全部更新且来源变为 `user-config`。
4. 通过 `Settings → Cell Config → Export definitions` 导出 JSON，供团队成员导入或通过 `--cell-config` 传入启动脚本。

### 4. Debug 手工微调与 Golden 复盘

1. 调试时在 URL 显式加入 `?debug=1`（已有查询参数则追加 `&debug=1`）并重新加载，点击 `Debug: Adjust` 进入校准模式。默认页面关闭编辑。
2. 拖拽调整节点位置，或在 `Inspector → Adjust` 修改尺寸/属性/引脚方向，释放鼠标检查局部重布线。
3. 再次点击 `Debug: Adjust` 退出校准，通过 `File → Save Golden` 导出 `.json` 快照。
4. 普通模式同样可以复盘：先加载同一份网表，再通过 `File → Load Golden…` 恢复视图、路径查询与兼容的微调坐标；旧投影或不可安全布线的坐标按 [Golden 升级规则](#timingcompare-与-golden) 迁移。
5. 需要检查导线几何、布局差异和质量比较时，在 Debug 页面显式选择 `File → Save Golden diagnostics`；普通 `Save Golden` 只保存恢复数据。诊断导出无需开启 Adjust，远程等价命令为 `golden save <输出> --diagnostics`，默认页面会拒绝该选项。

### 5. 对比优化前后的两个模块（Resyn vs. Flex）

1. 加载包含两个模块的网表（或在 Compare 配置行用 `A files` / `B files` 独立导入两侧网表与时序）。
2. 点击顶部 `Compare`，确认 A/B 配对并点击 `Apply`。
3. 在 `Navigator → Design` 对比单元数、逻辑深度差值与模块注释属性，按 `Help → Compare legend` 核对蓝灰实线与棕橙虚线。
4. 在 `Sync & cone → Output cone` 选择共有输出端口同步对比扇入锥，或点击同名对象跨侧联动定位。

### 6. 放大画布并按需恢复详情

1. 通过 Search 或 `Navigator → Hierarchy` 打开目标模块。
2. 点击 Navigator 与 Inspector 的 `Hide` 按钮让画布占满整个工作区宽度，继续缩放或点击 `Fit view`。
3. 点击图中对象时顶部对象摘要同步更新；需要查详情时点击该摘要或 `Inspector` 开关展开，看完再 `Hide`。Compare 模式同样适用。

---

## 9.4 常见问题与排查

### 网表与导入

- **导入后显示 `Search-first` 提示页而没有直接画图？**
  这是针对超过 `500` 个单元的大模块的预期性能保护。请用顶部 `Search` 检索目标进入 `Focused`，或显式点击上下文栏 `Whole` 渲染全图。
- **打开 `Cell Config` 编辑器时显示 `BLACKBOX`？**
  当该 `cell type` 未命中内置规则且无自定义配置时，默认回退为 `BLACKBOX` / `unknown`。手动指定后点击 `Save`，在 Inspector 确认来源变为 `user-config`。
- **保存 `Cell Config` 后布局发生变化？**
  修改引脚 `input`/`output` 方向会改变驱动/负载拓扑流向，因此需要重新提取图并布局；大模块会自动保持当前 `Focused` 局部图，不会触发全图重排。
- **`Whole` 整图模式画面很细长或较慢？**
  数千单元或上千级串行长链建议优先使用 `Search-first` + 有限深度 `Focused`，并保持 `Fanout hubs` 开启（分组折叠已退役）。
- **为什么点击搜索结果、`Add to Focused` 与 `Replace roots` 效果不同？**
  点击**已绘制**的搜索结果仅居中定位、不改 roots；点击**未绘制**的搜索结果自动**追加**为 root；`Add to Focused` 显式追加；`Replace roots` 显式清空旧集合仅保留当前选中项。上限 32 个 roots，跨模块搜索自动切换独立工作区。

### 多比特连接与算子

- **RTL 能导入，为什么部分逻辑没有画出来？**
  受限 RTL 按过程块检查支持范围与赋值完整性；不支持的块停止转换，模块内其它受支持的实例和过程仍可显示。打开 `Log` 查看 `netlist.always.resolve` 的诊断码、模块及源码位置，再按 [第 2 章的示例和诊断表](02-import-and-libraries.md#受限-rtl-过程) 核对。声明初始化不会作为复位；图能显示也不等于完整综合或仿真已通过。

- **为什么多位端口只画一个节点，怎样逐位查看？**
  `Settings → Display → Connections` 默认选 `Buses`，按声明合并多位 I/O，并以粗线、位宽和切片标签表达连接。选择 `Bits` 可查看预算允许的逐位连接；这会改变显示投影，不会把算术算子综合成标量门。搜索或选中的整端口、位和区间仍使用源身份，历史和 Inspector 可继续对应原信号。
- **Split / Join 是否是新增逻辑，如何确认有没有接反位序？**
  它们是总线拆分、拼接的展示接点，不增加逻辑级数。点击接点或相关导线，在 `Inspector → Connections` 核对引脚、位区间、信号与连接目标；隐藏 `Show aliases` 后仍保留可证明的位序映射。拼接中的低位由连接位置决定，不能只按标签里出现的数字推断。
- **为什么名称像 `a[7:4]`，检查结果却是一个标量？**
  Verilog 的转义名称 `\a[7:4] ` 可以合法表示一个完整标量名，区别于向量 `a` 的切片。检查原始声明和 Inspector 中的完整名称；远程对象解析优先保留实际存在的精确线网身份，不会强行把该标量解释成区间。
- **巨大总线在 `Bits` 下没有全部展开，是连接丢失吗？**
  详细显示受累计物化预算保护，超过预算会保留紧凑区间或带诊断的部分结果，不承诺逐位展开全部位宽。`v1.8.1` 修复了实例引脚上的宽拼接和嵌套复制在预算回退时丢失连接信息的问题。先切回 `Buses`，按所需位或小范围查询连接，结合 `Diagnostics` 检查预算或宽度未解析的原因；大设计继续优先使用 Search-first / Focused。
- **区间能选中、能检查，为什么 `net route` 拒绝它？**
  多个位合成的查询区间可能没有独立的实际 net。布线覆盖只作用于完整图中的真实线网；仅供检查的区间返回 `INVALID_ARGUMENT`，不会静默生成无效覆盖。参见 [远程总线区间示例](08-remote-workbench-and-eda.md#选择和检查总线区间)。
- **切换 Buses / Bits 或符号后控件跳回原值，画布也没变？**
  本次布局或挂载可能失败，原工作区被保留。查看状态栏和 [Log 详情及 JSONL](#显示切换失败时检查什么)；快速连续切换时，已取消的旧请求不会覆盖新工作区，也不会单独记作错误。

### Liberty 大库与长任务

- **加载库时提示超过 16 MiB，GB 级 `.lib` 应该怎么打开？**
  当前版本的 `liberty load` 以及服务器选择器 / `files import` 中的 `.lib`、`.lib.gz` 在服务器分块读取并解析。普通服务器输入的 16 MiB 单文件、24 MiB 批次限制仍然保留。Liberty 源文件及 gzip 解压后的数据各限 16 GiB，提取的接口限 64 MiB，因此源文件未达 16 GiB 也可能因接口超限而被拒绝。若仍见旧的 16 MiB 报错，确认已完整更新 Windows 包或 Linux 二进制、重启更新后的 `ngb` 服务，并刷新或重新配对浏览器页；库应走 `liberty load` 或 `files import` 中的 `.lib` / `.lib.gz`，不要通过 `design open` 或 `--text` 传入大库。详细支持范围与页面入口见 [Liberty 库教程](02-import-and-libraries.md#25-liberty-标准单元库lib)。
- **终端约 90 秒返回 `WAIT_TIMEOUT`，库导入失败了吗？**
  这是等待回执超时，后台任务没有因此取消。用回执中的 `requestId` 执行 `job status REQUEST_ID` 查看当前状态，或 `job wait REQUEST_ID --timeout 1200000` 继续等待；后续大库加载可用 `--async` 立即返回请求号。保持目标浏览器标签页和连接打开，不要因等待超时重复加载。同一流程在 `ngb>` 内直接输入命令，在独立 shell 中需加 `ngb cmd --state-file …`，完整示例见 [命令行与异步任务](08-remote-workbench-and-eda.md#83-独立进程-cmd-子命令与异步任务)。
- **如何取消大库扫描？失败会清掉原来的库吗？**
  在 `Settings → Liberty` 点击 `Cancel import`，或向该页执行 `liberty cancel`；关闭菜单不会取消。取消、源文件读取期间发生变化、gzip 解压或解析失败均保留旧库，待新库成功才替换。先查 `liberty status` 或库面板确认当前库；真实错误可展开 `Log` 详情并导出 JSONL，服务器读取错误还需查看 [启动器磁盘日志](#92-终端与启动器磁盘日志)。

### Timing、Compare 与 Golden

- **导入 Timing 后画布没有时序徽标？**
  依次检查：① `Settings → Timing` 的 `Metric` 是否为 `None`，或缩放倍率是否 `< 0.65`（触发 LOD 隐藏）；② `@module` 或 JSON `"module"`/`"modules"` 是否与当前模块一致；③ `point` 是否匹配当前模块对象；④ 列式文本表头与数据列是否对齐。若仅部分 cell 缺时序，选中后打开 `Inspector → Timing` 查看候选路径、作用域过滤与告警，并可点 `Log cell timing details` 导出排查。
- **Compare 中的棕橙虚线表示什么？**
  通常提示端口未匹配，或某种门类型、线网名只在单侧出现。红色时序徽标提示 Slack 低于阈值。详见[对比图例](05-timing-and-compare.md#跨侧联动与启发式结构差异高亮)。功能等价性需要单独验证。
- **为什么 Layout Golden 无法加载？**
  请先载入对应网表。加载时校验 Golden 所带的领域、文档、源码身份与目标模块/层次 occurrence；源码不匹配时拒绝导入，原画布和历史保留，状态栏与 `Process Log` 给出原因。早期普通 Golden 可能缺少部分身份字段，仍按可用信息匹配并重新验证布局；Show Path Golden 必须带来源指纹。
- **升级 v1.8.0 后为什么没有 Simple，旧会话还能打开吗？**
  Simple 已移除，旧会话保存的 Simple 首选项在加载时迁移为 AnchorLayered，已保存的有效 ELK 选择保留。远程 `layout providers` 只列 AnchorLayered（`native-layered`）和 ELK（`elk-layered`）；显式请求 `layout provider simple-layered` 返回 `INVALID_ARGUMENT`。首选项迁移可在 Log 中看到 `layout.provider-preference-migrated`，无需手工修改存档。
- **旧 Golden 已加载，为什么坐标或 Split / Join 外形变了？**
  旧显示投影只保留仍可匹配的坐标，早期矩形总线接点按当前紧凑接点重建，迁移记录为 `golden.projection-migrated`。如果保存的几何无法满足当前布线约束，但当前自动布局有效，则跳过旧位置与尺寸、保留语义覆盖并恢复自动布局，记录 `golden.geometry-reset`。若自动布局也无有效结果则报告失败，不能把它当作成功恢复；迁移后核对画布，再另存新版 Golden。

### 界面、恢复与安全

- **选择 Canvas 2D 后变回 SVG，如何判断是否失败？**
  `Auto` 会按当前图选择后端；显式 Canvas 遇到上下文丢失、准备或绘制失败时也可能回退 SVG。先核对 `Settings → Display → Renderer`，再在 `Log` 查看 `render.canvas-context-lost`、`render.canvas-prepare-failed` 或 `render.canvas-paint-failed`，保留原始 `error`、文档及 Compare 侧信息；已挂载后的 SVG 回退失败会另记 `render.canvas-fallback-failed`，其余失败查看对应 Render 详情。不要仅凭仍能看见画布判断本次切换成功。正常切换不需要 Debug，SVG 导出与显示后端独立。
- **升级后顶部空白消失，旧存档的节点会被移走吗？**
  新 Netlist 工作区取消默认顶部留白，旧 Session/Golden 按其实际偏移与绝对覆盖恢复。普通打开新网表会采用新默认值，实际追加保留当前兼容留白；模块、Focused、Compare 和 Reset 不会把旧档偷偷改为新基底。具体迁移与核对步骤见 [第 4 章](04-layout-routing-and-adjust.md)。
- **恢复 Session 后视口 Fit，但节点微调仍在？**
  缺失 frame 的旧档走兼容恢复；未知版本或损坏的 frame 会记录 `viewport.frame-invalid` 警告，仅回退相机到 Fit，保留其余可恢复数据。打开 Log 详情并导出 JSONL 核对原异常及工作区。Golden 不保存相机，加载后 Fit 属于正常行为。
- **为什么没有 Adjust，或远程编辑返回 `DEBUG_REQUIRED`？**
  在 URL 加入 `?debug=1`（已有查询参数则追加 `&debug=1`）并重新加载，再打开 `Debug: Adjust`。Session、Golden 和远程命令不能授予编辑权限。普通页面仍可用 Cell Config、Route net、Reset view overrides、加载 Golden 与 SVG 导出。详见 [Debug 微调工作流](#4-debug-手工微调与-golden-复盘)。
- **Canvas 2D 是否保证大图比旧版本更快？**
  不保证。Canvas 影响绘制方式，布局和重布线仍需时间。大型设计建议先用 Search-first 搜索目标，再用有限深度的 Focused 查看局部，按需切回 Whole。[第 4 章](04-layout-routing-and-adjust.md#43-显示选项与大图渲染策略)介绍了 Auto 如何选择后端。

- **缩小后为什么只剩端口名，单元标题和时序文字不见了？**
  这是低倍率细节隐藏。输入/输出端口名称保留，普通单元标题、引脚名、线网标签和时序文字会隐藏；放大或用 `F` 定位选中对象即可查看细节。收起或恢复左右面板保持原来的缩放与细节状态。

- **左右面板不见了，或点击对象后不弹出详情？**
  点击顶部 `Navigator` / `Inspector`（或顶部对象摘要）即可恢复。主动隐藏 Inspector 后点击对象不会强制弹出；窄屏抽屉在点击画布或刷新后收起且两侧不同时展开。
- **更新版本后还是旧界面，或面板偏好没沿用？**
  确认启动器来自最新程序包并访问启动器输出的实际 URL；Windows 需完整替换程序包、Linux 单文件版需使用新二进制；必要时强制刷新浏览器。面板偏好按浏览器与站点地址（含端口）保存，换端口后需重新设置。
- **刷新页面与关闭标签页后哪些数据会保留？**
  同标签页刷新从 `sessionStorage` 恢复网表或 AIG 工作区。服务器文件只保存来源引用和身份，需在同页重新授权并核验，通过内联命令输入的设计需重新提交。`Cell Config` 与面板偏好保存在 `localStorage`，Liberty 库仅驻留页面内存。详见[刷新限制](08-remote-workbench-and-eda.md#文件在哪里解析)。
- **运行时安全与离线边界是什么？**
  服务只监听本机回环地址，打开本地文件时浏览器不会上传文件正文。`ready` 链接含启动或配对凭据，分享日志或截图前请遮盖完整链接。

### AIG 与 Level

- **点选 AIG 节点后看不到相关结构，或只看到部分关联？**
  确认右侧在 `Inspector → Analysis`，左侧当前范围的分析已完成。分别清空 `Related blocks` 和 `Related reconvergence` 的筛选，滚动查看后续结果。查询 PO 时先经 `Connections` 跳至驱动 AND。重收敛关联只覆盖两条见证路径，仅出现在并集其他路径上的对象可能没有关联。
- **块标签与输出名称的 XOR / XNOR 含义不同？**
  块标签以正相根函数为准；查看 `Root output uses` 中该输出端口的公式即可确认经过出边极性后实际得到的函数。
- **分析显示完成，为什么 `Path union` 仍在计算或显示 `partial`？**
  主结构分析与按需路径并集各自独立运行与计费；并集受限不影响已证明的两条见证路径。
- **文件后缀正确但 AIG 导入失败？**
  `.dot` 须符合 ABC `write_dot` 约定；`.blif` 须为平坦两输入组合逻辑，不支持 `.latch`、`.subckt`、`.gate` 或超过两输入的真值表。
- **AIG 红色高亮是否代表 STA 时序违例？如何填入层级与裕量？**
  红色高亮表示按整数逻辑级数计算的最长拓扑层级路径（未载入 Level 时为单位 AND 深度，载入后计入主输入初始 `at_level`），非物理时间延时。通过 `File → AIG + Level → Open levels…` / `Paste levels…` 导入 `.level` 后可在 `Inspector → Analysis` 查看整数级 AT / RT / Slack。
- **在 `Navigator → Objects` 筛选后，画布为什么没变小？**
  `Objects` 筛选仅过滤左侧列表，点击 `Show selection` 可定位当前选中项所在页；裁剪画布请使用 `Focused` 或 `Show Path`。
- **遇到 Graphviz 布局超时（20 秒）怎么办？**
  点击 `File → Cancel AIG import`，勾选 `File → Open AIG in Search-first`（或在粘贴对话框选 `Search-first`）重新导入，再通过 `Focused` 或 `Show Path` 仅布局局部子图。
- **为什么 Timing、Golden、Compare、Liberty 或 Cell Config 按钮不可用？**
  这些功能专属于门级 Verilog 网表工作区；AIG 使用同组的 `Open levels…` / `Paste levels…` 与 `Add AIG file(s)…`。重新打开 Verilog 网表即可恢复全部网表功能。
- **标签页刷新恢复等同于保存文件吗？**
  AIG 会话（含多图与 Level 附件）仅存于当前标签页的 `sessionStorage`。长期保存请保留原始 `.dot` / `.blif` / `.level` 文件，并按需用 `File → Export SVG` 导出图形。

---

> 下一章：[10. Live Snapshot Compare 与公开 Adapter 接入](10-live-snapshot-adapter.md)
