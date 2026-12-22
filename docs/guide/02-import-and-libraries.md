# 2. 导入设计、多文件合并、Liberty 库与 Cell Config

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[1. 安装、运行与界面总览](01-getting-started.md)

本章覆盖所有数据导入入口、批量导入与失败保护规则、支持的 Verilog 语法与注释属性、Liberty（`.lib`）标准单元库管理，以及自定义单元语义配置（Cell Config）。

---

## 2.1 从 File 菜单打开与追加文件

普通文件选择、拖放和粘贴都在当前浏览器解析。`Open from server…`、命令行与启动参数指定的文件在服务端解析，页面只接收结构化结果和进度等信息。详见[文件在哪里解析](08-remote-workbench-and-eda.md#文件在哪里解析)。

点击全局栏 `File` 菜单，顶部为统一入口，下方按 **`Netlist + Timing`**、**`AIG + Level`** 与 **`Export & snapshots`** 分组：

- **`Open design…`**：支持同时单选或多选 `.v`、`.sv`、`.dot`、`.blif`、`.level`、`.txt`、`.csv`、`.tsv`、`.timing`、`.sta`、`.log`、`.rpt`、`.json`，自动识别并配对导入 Verilog + Timing 或 AIG + Level。
- **`Open from server…`**：当页面通过 SSH 配对连接到后端服务时显示，默认可浏览服务用户有权限访问的目录并执行打开或追加；显式指定 `--browse-root` 时限制在指定目录内（详见 [8. SSH 远程工作台与 EDA 集成](08-remote-workbench-and-eda.md)）。
- **`Netlist + Timing` 分组**：
  - `Add design file(s)…`：向当前已打开的 Verilog 设计追加合并一个或多个网表文件。不同文件中的同名模块自动以 `<模块名> [<文件名>]` 区分显示，同时保留原始模块名用于层次化实例引用、Compare 自动配对与 `@module` 时序匹配。
  - `Paste netlist…`：在弹窗中粘贴结构化 Verilog 代码，点击 `Draw`（或按 `Ctrl+Enter` / `Cmd+Enter`）解析绘图。
  - `Open timing…` / `Add timing file(s)…`：替换或向当前时序数据集追加时序报告（支持 `.log`、`.txt`、`.rpt`、`.timing`、`.sta`、`.csv`、`.tsv`、`.json`）。
  - `Paste timing…`：明确按 Timing 格式粘贴并解析，避免短小文本被自动识别为 Verilog。
- **`AIG + Level` 分组**：
  - `Open AIG…`：打开 ABC AIG DOT 或平坦两输入组合 BLIF，进入独立 AIG 工作区。
  - `Add AIG file(s)…` / `Append pasted AIG…`：向当前页面的 AIG 集合追加多份独立的 DOT / BLIF，并通过顶栏 `Active AIG graph` 切换。
  - `Paste AIG…`：粘贴 DOT 或 BLIF 文本，可选 `Logic View`、`Search-first` 或 `Standard` 视图提交。
  - `Open AIG in Search-first`：勾选后，后续打开或拖入的大型 AIG 先建索引再按需布局。
  - `Cancel AIG import`：在导入或布局进行期间随时取消，安全保留原视图。
  - `Open levels…` / `Paste levels…`（AIG 活动时启用）：为当前 AIG 导入 `.level` 层级与裕量报告（详见 [7. AIG 工作区完整指南](07-aig-workspace.md)）。

成功导入新设计会替换当前 Design 并重建模块列表、搜索索引、诊断信息与视图状态；若新输入解析失败，系统报错并安全保留此前已成功加载的 Design。

**超大文本粘贴优化**：当粘贴超过 `256 KiB` 字符的大网表或长时序文本时，弹窗在内存中完整保留原文，仅在界面渲染带提示的头部预览，避免浏览器卡顿。预览状态下可直接粘贴替换、`Ctrl+A` 复制完整原文或点击 `Draw` 提交完整原文；点击 `Clear` 清空，确实需要手改时可点击 `Edit full text` 展开完整原生文本框。

---

## 2.2 拖放与全局粘贴

没有模态窗口时，可把文件拖到工作台，或在输入框外按 `Ctrl+V` / `Cmd+V`。打开帮助、恢复选择、路径报告或其他对话框时，粘贴和拖入文件都不会替换底图。输入框仍接受正常的文字粘贴。

直接粘贴 JSON 时，浏览器在 Worker 中识别 Timing 或 Golden，识别完成后复用解析结果。无关对象不会替换设计。损坏的报告请在 Log 中查找 `paste-json` 和出错行列。系统支持以下内容。

- 结构化 Verilog 网表（`.v` / `.sv` / `.txt`）
- 时序报告文本（Tabular / CSV / JSON）
- AIG 文件或文本（ABC AIG `.dot`、两输入组合 `.blif`）
- AIG `.level` 文件，或含 `point` 及 `at_level` / `rt_level` / `slack_level` 至少一项的表格文本
- CI 初始层级表格：第一列为 `ci`，后续包含 `newCiLv`；支持 `.csv` / `.tsv` / `.txt`，其他列只在 Inspector → Analysis 查看。[格式与示例](../design/aig_level_format_spec.md)
- 布局快照文件（Layout Golden `.json`）
- Liberty 标准单元库（`.lib`、`.lib.gz` 或 `library(...) { ... }` 文本）

> 自定义 `Cell Config` JSON 请通过 `Settings → Cell Config → Import definitions…` 或命令行 `--cell-config` 导入。

通过文件选择、拖放或粘贴文件打开通用扩展名的网表时，系统先读取开头的 64 KiB。若长注释或编译指令让首个 `module` 超出这段范围，系统会再读取该文件全文确认类型，随后按正常导入顺序处理。

---

## 2.3 批量导入顺序与失败保护

当一次选中、拖入或粘贴多个文件时，系统按领域与依赖关系自动编排：

1. **网表批次依赖顺序**：严格按 **Liberty（如有）→ 网表 → Timing → Golden** 串行执行；同一批次含多个 Verilog 或多个 Timing 文件时，首个文件建立数据集，其余同类型文件自动追加合并。
2. **AIG + Level 智能配对**：一张 AIG 与一份 Level 一起导入时自动绑定，顺序与文件名均可自由选择；多张 AIG 与多份 Level 同批导入时，优先按同名文件主干配对（如 `before.blif` 配 `before.level`），若仍存在歧义则在修改工作区前拒绝并提示。混合批次同时包含网表与 AIG 时，先完成网表及其附件，再切换至 AIG 工作区。
3. **依赖保护与部分成功**　自动识别的批次若包含网表、AIG 或未识别的输入，必须有同批成功加载的网表，才能继续应用 Timing 和 Golden。服务器重试会记住同批已成功的网表。单独导入附件仍以当前设计为目标。AIG + Level 配对读取失败时不会把 Level 套到旧 AIG。Liberty 导入失败会保留原库，混合批次中的其它独立输入仍可能继续导入。命令回执为 `partial` 时应逐项查看文件结果。
4. **单份 Liberty 约束**：单次批量操作至多接受一份 `.lib` 或 `.lib.gz` 文件；包含多份库时整体拒绝并提示，避免按文件顺序隐式挑选工艺角（Corner）。
5. **活动视图保护**：所有新输入均在后台完成解析与校验后再提交视图，失败或取消不会破坏当前正在浏览的画面。

本地批次结束后，底部状态栏汇总成功数与文件总数，并列出失败、跳过或取消的数量。例如 `Imported 1/3 · 1 failed · 1 skipped` 表示一份文件已提交，一份导入失败，另一份因缺少依赖而跳过。点击 `Show errors` 可在 Log 定位本批仍保留的第一条错误并展开详情。AIG 和配对的 Level 按两份文件计数，任一出错时两者都不会提交。主动取消只停止剩余工作，已提交的文件仍有效。发起新导入后，旧批次不会覆盖新的状态提示。

---

## 2.4 支持的 Verilog 语法与注释属性

本工具以综合映射后的门级结构化 Verilog（Gate-level Structural Verilog）为主要输入。`v1.8.1` 同时支持下述受限 RTL 过程，适合检查寄存器、复位/使能和组合数据通路；通用 RTL 仍需先由上游工具转换。

- `module` / `endmodule` 模块定义，ANSI 与非 ANSI 端口声明
- `input`、`output`、`inout`、`wire`、`reg`、`logic`、`supply0`、`supply1` 声明与向量位宽（如 `[31:0]`、`[0:0]`），保留 packed range 与 `signed` / `unsigned`。`supply0` / `supply1` 按声明宽度提供全 0 / 全 1 驱动。
- 位选择/切片（`bus[7]`、`bus[3:0]`）、拼接表达式（`{a, b[1:0]}`）与常量字面量（`1'b0`、`4'hF`）
- `assign` 和实例输入支持整数算术、比较、位运算、逻辑运算、移位和三元表达式。位选、范围切片、拼接、复制和常量保留连接顺序。
- 声明范围支持整型 `parameter`、`localparam`、具名与按序实例参数覆盖，以及范围常量表达式中的 `$clog2`。
- 命名端口连接的单元实例化（如 `NAND2 u0 (.A(n1), .B(n2), .ZN(y));`）
- 转义标识符（Escaped identifiers，如 `\u_top/reg[0] `）与层次化名称
- **结构化注释属性（Structured comment attributes）** 支持 `// module: t, type = attr, tag=yes` 形式的注释。目标可以是 `module`、`port`、`bus port`、`net`、`bus net`、`instance` / `inst` / `cell`。在 `Navigator → Design` 查看模块属性，在 `Inspector → Attributes` 查看对象属性和子模块引用属性。选中线网切片时显示整根线及与选区相交的注释。例如 `// net: data[7:4], type = attr, tag=high` 不会出现在 `data[3:0]` 上。折叠 `assign` 后会同时列出相应别名的注释。

### 受限 RTL 过程

通过 `File → Netlist + Timing → Paste netlist…` 粘贴以下代码并点击 `Draw`，或保存为 `.sv` 后从 `Open design…` 打开：

```verilog
module rtl_preview(
  input clk, rst_n, en, sel,
  input [7:0] a, b,
  output reg [7:0] q,
  output logic [7:0] next_data
);
  always_comb begin
    if (sel) next_data = a + 8'd1;
    else next_data = b;
  end

  always_ff @(posedge clk or negedge rst_n) begin
    if (!rst_n) q <= 8'hA5;
    else if (en) q <= next_data;
  end
endmodule
```

画面中可查看加法器、组合 MUX 和一颗 8-bit DFF。DFF 保留 `CLK`、低有效 `ARST` 和 `EN`，复位值 `8'hA5` 不会把寄存器拆成 8 颗。切换 `Settings → Display → Gate symbols`，可查看有证据的时钟三角和低有效气泡；选中节点在 Inspector 查看过程类型、源码位置、触发沿、复位方式/极性/值及宽度转换。Single、Compare、Focused 与 SVG 导出沿用这些来源信息。

按下面步骤核对这张图：

1. 保持 `Connections → Buses`，从输出 `q` 的连接详情追到 DFF，核对 `D` 来自 `next_data`、`Q` 驱动 `q`，并检查 8-bit 数据宽度。
2. 切换 `Gate symbols → Conventional`，检查 `CLK` 的时钟三角、`ARST` 的低有效气泡，以及独立的 `EN`。`8'hA5` 是复位值；不要仅凭寄存器外形推断复位或使能。
3. 选中组合 MUX 和加法器，在 `Inspector → Attributes` 核对表达式、端口角色和源码位置。切换 `Bits` 仅展开连接细节，向量 DFF 与算子仍保留为多比特节点。
4. 在另一次导入中删去组合块的 `else next_data = b;`，打开 `Log` 并查看 `always-inferred-latch`：缺少赋值路径的组合块不生成部分硬件，时序块仍可显示。恢复完整代码后重新导入，即可继续正常浏览。

支持的过程规则：

- **时序过程**：`always @(posedge/negedge clk …)` 或 `always_ff @(…)`，使用非阻塞赋值 `<=`。支持单个时钟沿和至多一个异步复位沿，敏感项可用 `or` 或逗号分隔。支持 `begin/end`、命名块、`if/else if/else` 和普通 `case/default`。
- **复位和保持**：外层复位条件与敏感列表中的复位沿一致时提取 `ARST`；仅时钟敏感、外层分支赋常量时可提取 `SRST`。例如 `if (rst) q <= 0; else q <= d;` 可显示同步复位。`if (en) q <= d;` 的缺省保持或 `else q <= q;` 可提取 `EN`。控制优先序仍由源码决定；不能安全提取的普通/同步次态选择保留为前端 MUX。敏感列表含异步控制沿、却无法证明每个目标的常量复位时，整块拒绝降级，不丢弃异步语义改画同步 MUX。
- **组合过程**：`always @*`、`always @(*)` 或 `always_comb`，使用阻塞赋值 `=`。每个目标须在所有可达路径上获得完整赋值，可用 `else/default`，也可先默认赋值再条件覆盖，如 `y = a; if (en) y = b;`。普通 `case` 保留四态匹配；未知选择值没有覆盖时仍会告警。向量 `if` 条件按整个向量的真假处理。
- **目标与声明**：过程赋值目标须为 `reg` / `logic`，或显式声明该存储类型的输出；支持完整变量、常量 bit 及互不重叠切片。多个过程驱动同一目标时保留多驱动诊断。`reg [3:0] q = 4'd0;` 等声明初始化只产生 `unsupported-inline-assignment` 告警，不解释为上电初值或硬件复位。

尚不支持循环（`for/while/repeat/forever`）、存储器与多维数组、`initial`、`task/function`、`generate`、宏预处理、动态赋值目标、通配 `casez/casex`、显式 `always_latch` 和仿真时序控制（`#delay`、语句内事件、`wait`）。同一组合块内读取其已赋值区间的阻塞顺序链也会保守拒绝，例如 `y = a; z = y;`；可改为独立连续赋值，或交给上游综合工具处理。这些能力不构成完整 RTL 编译、综合或功能仿真支持。

遇到部分绘制时，打开底部 `Diagnostics` 或 `Log` 的详情；过程告警包含 `netlist.always.resolve` 操作、模块和源码位置，可复制或导出 JSONL。常见诊断如下：

| 诊断码 | 含义与处理 |
| --- | --- |
| `always-inferred-latch` | 组合目标缺少可达路径的赋值，或使用了不支持的显式 latch 过程。补齐默认赋值/分支后再导入；本工具不会把该块伪装成纯组合电路。 |
| `always-sequential-overwrite-unsupported` | 阻塞读回/顺序依赖或不支持的重叠写区间。先由上游工具处理或拆成能明确表达依赖的受支持结构。 |
| `always-mixed-assignment-kind` | 同一块混用了 `=` 与 `<=`。组合块使用 `=`，时序块使用 `<=`。 |
| `always-reset-polarity-mismatch` | 复位条件与敏感列表中的沿极性矛盾，需核对原始 RTL。 |
| `always-lowering-budget` | 语法、决策树或生成算子超过安全预算。缩小输入范围或先生成结构化网表；不通过截掉半个过程块继续绘图。 |

不支持或缺路径的过程块整块停止降级，模块内其它受支持的实例/过程仍可显示；导入成功不代表所有 RTL 都已生成硬件。完整处理通用 RTL 时，请先由上游 EDA 工具展开宏、层次生成和行为过程，再导入结构化网表。

---

## 2.5 Liberty 标准单元库（`.lib`）

`Settings → Liberty` 展开独立库管理面板（不占用左侧导航栏），用于离线加载、替换、取消和卸载 `.lib` 或 `.lib.gz` 标准单元库（Single 与 Compare 共用）：

### 导入与生命周期

- 点击 `Load .lib` 选择 `.lib` 或 `.lib.gz`，或直接拖放文件、全局粘贴 `library(...) { ... }` 文本；支持先加载库再加载网表。在 `ngb>` 终端执行 `liberty load /path/to/cells.lib`（也接受 `.lib.gz`），不需要先手工提取接口；独立 shell 用 `ngb cmd --state-file ./ngb.state --page p1 liberty load /path/to/cells.lib`。
- 收起菜单（再点按钮、点外部或按 `Esc`）不会卸载库或中断扫描；如需中止正在扫描的大库，点击 `Cancel import`。
- 每次成功导入会替换当前库并立即刷新连接方向与门类型；点击 `Unload` 恢复无库命名推断语义。
- 若遇到语法错误、超限或同名 `cell` 冲突，系统拒绝新库并保留旧库（单文件允许多个不同名 `library` 块，但 `cell` 名称必须全局唯一）。
- **内存驻留**：Liberty 库仅保存在当前页面内存中，刷新或重开标签页后需重新加载，不会写入 `Cell Config`、`sessionStorage` 或 Golden 文件。

### 语义推断优先级与诊断

- 选中单元后，Inspector 顶部摘要显示库名、源文件名和推断来源。取自库声明的引脚方向来源标记为 `library`。
- 在 `Attributes → Definition & inference` 核对 `Library logic`，展开 `Inference details` 可读到每个输出的 `Function <pin>` 原文。Connections 展示解析后的引脚方向，不展示面积、电容、功耗或延时表。
- 存在真实 `module` 定义的层次化子模块始终遵循其模块端口声明；对于原语（leaf）单元引脚，方向优先级从高到低依次为：
  **Debug 编辑或旧存档恢复的单实例 `Adjust` 覆盖 > `Cell Config`（含显式 `unknown`）> Liberty 库声明 > 内置识别**。未加载 Liberty 时，先匹配已验证的精确类型和引脚目录，再使用旧命名规则。
- 缺失 `cell` / `pin` 或人工配置与库声明冲突时，底部 `Diagnostics` 会明确提示；电源/地引脚（`pg_pin`）与内部引脚不作为信号连线绘制。

### 支持子集与容量边界

- `.lib`、`.lib.gz` 和粘贴文本使用相同的语句边界规则。跳过的 `area`、`capacitance`、`fanout_length(...)`、`values(...)` 等元数据可以用换行代替分号。数值可以写在冒号的下一行，组头后的 `{` 也可以另起一行。`direction`、`function`、`members(...)` 等接口属性仍须用分号结束。若错误指向下一条属性的冒号，请检查上一条语句的分号。
- 支持标量接口、`pg_pin`、`ff` / `latch` 标记、三态标记，以及带显式 `type` 位范围的同方向 `bus`。常见 `AND` / `NAND` / `OR` / `NOR` / `XOR` / `XNOR` / `BUF` / `INV` / `MUX` 采用有界布尔识别；复杂逻辑、常量、多输出、锁存器与三态单元保持保守展示。面板展示前 20 条告警（完整告警保留在库模型中）。
- 大于 64 MiB 的文件和 `.lib.gz` 会分块提取接口，保留 cell/pin、原始 `function`、顺序及三态属性，跳过 timing/power 数值表。提取输入的来源以 `[interface]` 标明，诊断中的解析行列针对提取文本，扫描错误则定位原文件；小型未压缩文件沿用原解析输入。
- `liberty load`、服务器选择器和 `files import` 中的 `.lib` / `.lib.gz` 在服务器读取、解压和提取接口。`.lib.gz` 需为单个 gzip 成员，拼接的压缩包请解压合并后重新压缩。读取期间文件变化会拒绝本次导入并保留旧库，取消可用 `liberty cancel` 或面板 `Cancel import`。
- **暂不支持**：`include_file`、二进制 `.db`、`bundle` 位映射、`bus` 成员区间简写；Liberty 仅辅助方向与门类型识别，不执行 STA 延时计算，命令行启动器暂不设 `--liberty` 参数。

| 输入或保留内容 | 上限 |
| --- | --- |
| `.lib` / `.lib.gz` 源文件 | 16 GiB |
| `.lib.gz` 解压后的源数据 | 16 GiB，压缩文件未超限也仍需满足这一项 |
| 提取后的接口、页面直接粘贴的 Liberty 文本 | 64 MiB |
| 单个 token、保留语句 | 各 1 MiB 字符 |

16 GiB 是源文件容量，不是可驻留接口模型容量。大量 timing/power 表会被跳过；若 cell/pin/function 等接口本身超过 64 MiB，仍会拒绝导入并保留旧库。

### GB 级库的加载与耗时

本地文件可直接用 `Load .lib` 或拖放；服务器上的库在已经配对的 `ngb>` 交互终端执行：

```text
ngb> liberty load /path/to/cells.lib.gz --async
ngb> job status <request-id>
ngb> job wait <request-id> --timeout 1200000
```

将 `<request-id>` 换成第一条回执返回的请求号；`--timeout` 单位为毫秒。默认等待 90 秒，返回 `WAIT_TIMEOUT` 且 `jobStatus=executing` 时继续查询同一任务，不必重复提交。需要停止时执行 `liberty cancel`，或点击面板 `Cancel import`；完成后再用 `liberty status` 查看当前库，并在 `Inspector → Attributes` 核对单元的函数和来源。独立 shell 的完整调用见 [8.3 命令行与异步任务](08-remote-workbench-and-eda.md#83-独立进程-cmd-子命令与异步任务)。

以下为 **2026-12-02 旧版传输流程** 的历史数据。该次测试把库文件分块发到浏览器解析，不能用于估算当前 SSH 服务端解析的耗时。测试使用 Xeon Gold 6248R、Chrome 146，宿主与浏览器位于同一机器，未清系统文件缓存。合成库包含两个 cell 和大量 timing/power 数值表。

| 测量 | 实测结果 |
| --- | --- |
| 128 MiB，Node 宿主到浏览器的完整导入 | 6.07 秒 |
| 16 GiB，Linux 单文件 `ngb` 到浏览器的完整导入 | 10 分 20 秒，约 26.4 MiB/s |
| 16 GiB，仅顺序读取源文件 | 13.55 秒，不含传输与解析 |

16 GiB 完整导入期间，`ngb` 宿主采样峰值 RSS 约 57 MiB，Chrome 多进程合计约 1.02 GiB（含共享页重复计数）；浏览器 JS 堆峰值约 48 MiB。库接口规模、机器性能、跨机器网络与导入后的工作区刷新都会影响耗时，不能把纯文件读取时间当作完整导入时间。

---

## 2.6 Cell Config（自定义单元类型配置）

默认布局下，不加载 `.lib` 也能识别内置目录覆盖的 Nangate45、IHP SG13G2、SKY130、ASAP7、GF180 和 GSC 类型。门外形由 `Settings → Display → Gate symbols` 控制，新工作区默认是 `Conventional`；旧会话未保存该设置时仍恢复为 `Rectangles`。AND、NAND、OR、NOR、XOR、XNOR、BUF 和 INV 使用标准符号，已确认的普通 MUX 使用梯形并将选择端移到顶部。复杂组合和多输出单元保留矩形外形。Show Path 按当前层级实例的有效输入→输出追踪，寄存器、黑盒和子模块也参与贯穿，每个实例计一级。寄存器、锁存器、时钟门、三态与物理单元显示明确类别。选中单元后，在摘要查看 `builtin` 来源与类别，在 `Attributes → Definition & inference` 展开输出依赖。

相似名称、额外或不符的引脚不会自动套用目录定义，但功能未知本身不会阻断 Show Path。方向歧义、多驱动或实际缺失的连接会在受影响查询中标为 partial 并给出原因。可用实际 Liberty 或 Cell Config 指定类别和引脚方向。

`Cell Config` 用于按 **单元类型（cell type）** 定义并持久化逻辑门类别与引脚方向，适合补充无 `.lib` 环境下内置规则尚未覆盖的工艺库原语单元。

### 创建或修改单元类型定义

1. 在画布或搜索结果中选中目标原语单元实例。
2. 点击 Inspector 底部的 `Edit cell type…`。
3. 在弹出的编辑器中设置 `Gate kind` 以及各个引脚的 `direction`。
4. 点击 `Save` 保存。

- **智能预填**：内置目录已识别的单元默认选择 `Auto (keep automatic recognition)`，并展示推断的引脚方向。原样保存或只改显示名称会保留自动识别及逐输出依赖。只修改某个引脚时，仅保存该引脚的方向覆盖。
- **支持的 `Gate kind`**：`AUTO`、`AND`、`OR`、`MUX`、`INV`、`NAND`、`NOR`、`XOR`、`XNOR`、`BUF`、`AO`、`OA`、`AOI`、`OAI`、`FA`、`HA`、`ADDER`、`EQ`、`LOGIC_NOT`、`REGISTER`、`LATCH`、`SEQUENTIAL`、`CLOCK-GATE`、`TRI-STATE`、`CONSTANT`、`MULTI-OUTPUT`、`COMPLEX`、`PHYSICAL`、`MACRO`、`BLACKBOX`。`AUTO` 保留自动识别；明确选择 `BLACKBOX` 将绘图类别设为黑盒，仍可在 Show Path 中贯穿。
- **支持的 `Pin direction`**：`input`、`output`、`inout`、`unknown`。
- 保存后，当前网表中所有属于该 `cell type` 的原语实例立即更新（真实子模块实例不受影响）。明确覆盖的门类别或引脚方向来源显示为 `user-config`；`AUTO` 门类别保留其自动推断来源。在大模块中保存时会自动保持当前 `Focused` 视图，避免触发全图重排。

### 删除、重置与本地持久化

- `Delete saved`：删除当前选中单元类型的自定义配置，恢复默认推断。
- `Settings → Cell Config → Reset all definitions`：清空浏览器本地保存的全部自定义配置。
- `Cell Config` 持久化保存在浏览器的 `localStorage` 中，刷新、重开标签页或导入其他网表后依然生效。

### 导入与导出 JSON

- `Settings → Cell Config → Export definitions`：按确定性字母序导出为 `netlist-cell-config.json`。
- `Settings → Cell Config → Import definitions…`：载入 version 1 JSON 配置；若与本地已有同名 `cell type` 冲突，会弹窗确认是否覆盖。格式非法或枚举值无效时安全拒绝，不破坏现有配置。

JSON 可附带 `operatorProfiles`。可用 `namespaces` 指定算子类型前缀，用 `aliases` 声明精确类型别名，并用 `definitions` 提供已知端口角色及位宽约束。上游把 `LOGICAL_0` 和 `LOGICAL_1` 用作未声明常量时，可启用 `"operatorProfiles": { "logicalConstants": true }`。当前作用域中的同名声明或参数仍按 Verilog 解析。见 [算子 profile 契约](../design/multibit_netlist_design.md#6-算子语义契约)。

导入按算子类型合并。已有同名算子时，确认后整组替换该类型的定义、属性和别名，避免混用两套接口。未涉及的类型全部保留。`logicalConstants` 与 `namespaces` 各为一项独立设置，值改变时需确认覆盖，命名空间列表整体替换，空列表也有意义。命令导入遇到冲突需要显式指定 `--on-conflict replace`。状态消息分别统计普通单元、算子类型和设置项，只有算子或设置时也可以导出、重置。

```json
{
  "kind": "netlist-cell-config",
  "version": 1,
  "cells": {
    "MY_NAND2": {
      "displayName": "MY_NAND2",
      "gateKind": "NAND",
      "pins": {
        "A": "input",
        "B": "input",
        "ZN": "output"
      }
    }
  }
}
```

---

> 下一章：[3. 网表浏览、搜索、层次导航、Focused 与重收敛分析](03-netlist-navigation-and-views.md)
