# 8. SSH 远程工作台、命令行启动器与 EDA/Tcl 集成

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[7. AIG 工作区完整指南](07-aig-workspace.md)

本章介绍通过 SSH 端口转发操作服务器文件与多页面工作台、交互式终端 REPL、185 条跨平台工作台命令、命令行启动参数、状态文件生命周期以及 EDA Tcl 辅助接口（`ngb.tcl`）。关于 Linux 单文件 `ngb` 的 CMake 构建与安装细节，请结合参阅 [Linux 单文件启动器指南](../LINUX_SINGLE_FILE_LAUNCHER.md)。

---

## 8.1 SSH 端口转发与服务器文件选择器

1. 在远程 SSH 服务器上启动服务。默认可以浏览启动服务的用户有权限访问的目录，首次打开位于启动目录；只有需要限定范围时才传 `--browse-root`（可重复指定，初始位置为第一个指定目录）：
   ```bash
   # 源码入口优先使用 Node.js 18+。Python 3.6+ 后端另需 ngb-file-ir/2
   ./ngb --no-open --port 4173
   # 可选：将浏览范围限定为指定目录：
   ./ngb --no-open --port 4173 --browse-root /work/run
   # 或使用 Linux 单文件二进制：
   /opt/eda/bin/ngb start --no-open --port 4173 --browse-root /work/run
   ```
2. 将监听端口转发到本地（如 `ssh -L 4173:127.0.0.1:4173 user@host`）。
3. 在本地浏览器打开启动终端打印的配对链接（`pairUrl`）。若本地转发入口与远端不同，只将主机和端口换成本地入口（如 `127.0.0.1:4173`），保留路径、查询参数和 `#` 后的全部内容。配对链接和启动授权不可公开。
4. 每个配对成功的标签页都会在顶部显示自己的页号（如 `p1`、`p2`）。点击 **`File → Open from server…`** 即可浏览服务器目录、切换子目录、按名称过滤、多选文件并选择导入动作：
   - 默认自动识别所选文件（单选主文件，或同时勾选 Verilog + Timing、AIG + Level）。
   - Liberty 库可选 `.lib` 或 `.lib.gz`，也可与网表一起导入；GB 级库会分块读取，无需先手工提取接口。
   - 支持明确选择打开设计、追加设计、追加 AIG、追加时序或为当前 AIG 补载 Level（`level open`）。
   - Compare 模式的 `A files` / `B files` 同样支持从服务器选取文件。

### 文件在哪里解析

- **服务器输入**　启动参数、`ngb>`、`cmd`、Tcl 传入的文件和 `Open from server…` 都由启动服务的机器读取、解压并解析。浏览器接收文件摘要、进度、诊断和分帧的结构化结果（IR），不接收文件正文。IR 仍包含查看设计所需的名称、函数、表达式或报告字段。
- **浏览器输入**　普通文件选择、拖放和粘贴由浏览器读取并解析，导入时不上传本地文件。即使当前页已通过 SSH 配对，规则也一样。终端 `--text` / `--stdin` 属于服务器输入。
- **多页与刷新**　每个 `pN` 独立维护工作区、库和请求。普通同标签页刷新时，服务器网表、AIG 和 Level 通过原页面重新授权并核验文件身份。重启服务、文件有变动、引用过期或文件不在允许的浏览范围内时，需重新选择。`--text` / `--stdin` 没有可重开的路径。Liberty 和临时导入的 Timing 需重新加载。带启动文件的链接另按[启动快照](#标准输出-ready-json-协议)处理。

Python 后端需要[同版文件解析器](server_file_ir_distribution.md)。如服务端或页面提示协议不兼容，请更新两端并重新配对。

默认模式可以用父目录按钮或 `Edit path` 转到其他目录，文件权限由运行服务的账户决定。显式配置了 `--browse-root` 后，范围外的路径（包括指向范围外的软链接）仍会被拒绝。NGB 的私有会话文件和日志始终不通过文件选择器开放；扩大目录范围需重启服务并重新配对。

### IDE 转发后页面一直加载或接口返回 403

有些 IDE 在远端连接 `localhost`。如果它解析为 `::1`，默认的 IPv4 服务收不到连接。可在远端源码目录按转发目标选择一条命令，临时设置 Node.js 监听地址。

| 远端 TCP 目标 | 启动命令 |
| --- | --- |
| 仅 IPv4 回环 `127.0.0.1`（默认） | `node tools/serve.mjs --no-open` |
| 仅 IPv6 回环 | `BIND_HOST=::1 node tools/serve.mjs --no-open` |
| IPv4 或 IPv6 回环 | `BIND_HOST=:: node tools/serve.mjs --no-open` |

`BIND_HOST` 未设置或为空时使用 `127.0.0.1`，也可显式指定该值。除表中三种地址外，其他值均会导致启动失败。`::` 在这里表示同端口双回环，服务始终只监听本机。若系统禁用 IPv6 或指定端口在任一回环地址上已被占用，双回环启动失败，不会自动切换为单地址。Tcl 和 Python EDA 客户端依赖 IPv4 配对地址，请保留默认设置，避免全局导出 `BIND_HOST`。

若首页能打开但接口返回 403，请检查 HTTP 请求头。转发器可以用 `localhost` 建立 TCP 连接，但要保留浏览器发送的数字回环 `Host`（如 `127.0.0.1:4173` 或 `[::1]:4173`）。Shell 命令、Provider 和工作台事件流拒绝 `Host: localhost:4173`。浏览器的 `Origin` 与 `Host` 中的主机或端口不一致也会导致同源检查失败。

---

## 8.2 交互式终端 REPL 与多页控制

在 TTY 终端直接启动服务时（默认开启 `--interactive`），终端会逐行打印工作台链接与状态文件路径并进入 `ngb>` 提示符：

- 输入 `pages` 查看所有已连接页面（ID、名称、当前设计、模式与状态），用 `use p1` 切换当前终端的默认目标页。
- 支持服务器路径 **Tab 补全**、引号包裹含空格路径、以及按 `↑` / `↓` 浏览最近 **100 条**命令历史（`text set` 与带 `--text` 的内联文本命令不写入历史）。
- 输入 `commands --available` 查看当前页适用的命令，`commands` 列出全部 185 条命令与 5 个简写，`help <命令>`（如 `help fs`、`help timing show`）查看详细参数与示例。

5 个简写分别为 `pages` → `page list`、`use` → `page use`、`open` → `design open`、`add` → `design add`、`add-timing` → `timing add`。

以下示例演示在两个浏览器标签页中分别操作网表与多份 AIG + Level（请将页号与路径替换为现场值）：

```text
pages
use p1
design open /work/run/top.v
timing add /work/run/top.rpt
module list
use p2
files import /work/run/base.blif /work/run/base.level
aig add /work/run/eco.blif
module list
module open g2
level open /work/run/eco.level
```

---

## 8.3 独立进程 `cmd` 子命令与异步任务

Node.js、Python、Linux 单文件 `ngb` 与 Windows 离线版共用同一套跨进程协议，可在另一个终端或脚本中向运行中的服务发送任意工作台命令：

```bash
ngb cmd --state-file "$HOME/ngb.state" pages
ngb cmd --state-file "$HOME/ngb.state" --page p1 design add /work/run/macros.v
ngb cmd --state-file "$HOME/ngb.state" --page p1 --side B timing show a
```

- **结果格式**：在终端直接运行时默认分行输出人类可读结果（错误首行给出错误码与原因）；传入 `--json` 或将标准输出重定向/接入管道时自动输出完整 JSON 回执。
- **异步长任务**可加 `--async` 立即返回 `requestId`，随后用 `job status <ID>` 查询或 `job wait <ID>` 等待。`job cancel <ID>` 可取消尚未开始执行的作业。
- **执行中取消**可在原页面点击带有 `Remote:` 的活动条上的 Cancel，或向同一页面发送 `activity cancel <requestId>`。该命令只中止指定作业正在执行的可取消活动，无匹配时返回 `cancelled: false`。用 `job wait <ID>` 确认原作业回执为 `cancelled`（错误码 `CANCELLED`）。库扫描也可使用下文的 `liberty cancel`。
- **等待时限**：默认等待回执 **90 秒**；`--timeout <毫秒>` 可延长本次等待。返回 `WAIT_TIMEOUT` 只表示终端等待结束，**不会取消后台任务**。保留回执中的 `requestId`，查询或继续等待同一任务，避免重复提交；浏览器目标页与连接应保持打开。
- **多页与侧别**：单页连接时可省略 `--page`，多页时建议显式传 `--page <ID>`；Compare 模式下用 `--side A` 或 `--side B` 指定目标侧。
- **185 条公开命令与 5 个简写**覆盖全部工作台操作：服务与页面管理（`page` / `job` / `activity`）、服务器目录与导入导出（`fs` / `files` / `design` / `timing` / `aig` / `level` / `export` / `golden`）、模块与导航（`module` / `hierarchy` / `search` / `history` / `viewport` / `panel`）、视图与布局（`view` / `focus` / `layout` / `display` / `adjust` / `net`）、时序/库/配置（`liberty` / `cell-config`）、对比与分析（`compare` / `path` / `analysis` / `log` / `diagnostics`）。完整参数与当前可用操作以运行中的 `commands` / `help` 为准。

### 在终端定位列表行

浏览器里的长列表可以连续滚动。脚本仍可用 `ui controls` 查看当前面板支持的列表引用 `ref`、当前页 `page` 和总页数 `pages`，再用 `ui page <列表引用> <页码>` 定位。页码从 1 开始，按当前界面筛选后的顺序计算。

例如，在右侧打开有 206 个引脚的 `Pin signals` 并清空筛选。执行 `ui page pin-signals 2` 会跳到第 101 行。若列表隐藏、已折叠或只有一页，先用 `ui controls` 确认可用引用。不可用的列表会返回 `UNAVAILABLE`，页号超出范围会返回 `PAGE_OUT_OF_RANGE`。

`--page p1` 用于指定浏览器页面。`inspect connections`、`path find`、`path report` 等查询仍可用 `--page-number` 指定结果页。`search open` 使用 `search find` 返回的结果引用。

在 Compare 中，`search open` 只接受当前已应用配对和实例上下文的命中。切换实例后即使模块名不变，旧结果也可能返回 `STALE_REFERENCE`。请重新执行 `search find` 并使用最新结果。

请原样传回搜索结果的 `id` 或完整 JSON 对象。名称含冒号时，旧式 ID 可能对应多个结果。遇到 `AMBIGUOUS_OBJECT`，请使用该条结果的新 ID 或完整对象。传入具名对象时，`name` 和 `localId` 保留名称中原有的 `cell:`、`net:` 前缀。

Compare 的 `search open` 会等待目标侧完成定位，必要时建立或扩展 Focused。对没有可显示连接的网，命令返回 `OBJECT_NOT_VISIBLE`。启用根同步后，若匹配侧已满，`focus add` 会以 `FOCUS_LIMIT` 拒绝整批添加，并指出需要腾出位置的一侧。

### 选择和检查总线区间

自 v1.8.0 起， `selection set`、`inspect show` 和 `inspect connections` 接受源信号的位或区间，例如 `net:a[7:4]`。下面在服务器的独立 shell 中创建小型测试网表并导入已配对的测试页 `p1`；将状态文件路径和页号换为启动输出中的实际值。若服务设置了 `--browse-root`，先进入该范围内的目录。对象名加引号，避免 shell 把方括号当作文件匹配符：

```bash
cat > ./bus-demo.v <<'VERILOG'
module top(input [7:0] a, output [3:0] hi, lo);
  assign hi = a[7:4];
  assign lo = a[3:0];
endmodule
VERILOG
ngb cmd --state-file "$HOME/ngb.state" --page p1 design open "$PWD/bus-demo.v"
ngb cmd --state-file "$HOME/ngb.state" --page p1 selection set 'net:a[7:4]'
ngb cmd --state-file "$HOME/ngb.state" --page p1 --json selection get
ngb cmd --state-file "$HOME/ngb.state" --page p1 --json inspect show 'net:a[7:4]' --tab summary
ngb cmd --state-file "$HOME/ngb.state" --page p1 --json inspect connections 'net:a[7:4]' --group load --page-number 1
```

选区回执保留 `net:a[7:4]`，负载查询只包含通往 `hi` 的连接，不包含 `lo`。切换画布上的 `Settings → Display → Connections → Buses / Bits` 后，仍按源信号身份解释该区间；当前命令目录没有单独切换 `Connections` 的 `display` 子命令。Compare 中先确认 A/B 已 Apply，并在上述对象命令中加 `--side A` 或 `--side B`。

普通源对象回执中的 `selection` / `object` 可作为 JSON 引用传回后续命令。工作台会核对文档、版本、模块、实例路径和侧别。切换设计或模块后应重新查询。过期引用返回 `STALE_REFERENCE`，不存在或与当前连接无匹配的范围返回 `OBJECT_NOT_FOUND`。被拒绝的 `selection set` 保留原选区。查询结果按现有连接的重叠区间返回，不能用查询成功替代完整声明范围校验。

**可以检查区间，不代表可以单独关闭该区间的布线。** `net route <net> <on|off>` 只接受当前完整图中的实际 net。上例的 `a[7:4]` 是可检查的组合区间；执行 `net route 'a[7:4]' off` 会返回 `INVALID_ARGUMENT`，不写入布线覆盖。需要关闭布线时，先从 `inspect connections` 或 Inspector 核对实际 net 名，不要把显示主干的合成 ID 或临时区间当作独立线网。失败回执与日志的检查方法见 [Process Log](09-logging-workflows-and-faq.md#91-浏览器-process-log-与-diagnostics)。

### 只读检查当前选中的总线主干和接点

将下面的加法器示例保存为 `identity_a.v`，在 Single 中打开它。

```verilog
module t(input [7:0] a,b,input [3:0] c,output [7:0] y);
// net: sum, type = attr, bus_tag = real_sum
// net: sum[7:4], type = attr, hi_tag = high_only
// net: y, type = attr, out_tag = real_y
wire [7:0] sum;
assign sum=a+b;
assign y={sum[3:0],c};
endmodule
```

选择 **Buses**，关闭 **Show aliases**，点击加法器与 Split 之间的主干。保持该选区，在另一终端执行以下命令。示例用 Python 3 从 JSON 回执中取出完整的对象引用。Compare 中先在目标侧点击，并在函数的 `--page p1` 后加 `--side A` 或 `--side B`。

```bash
inspect_bus_page() {
  ngb cmd --state-file "$HOME/ngb.state" --page p1 --json "$@"
}
page=$(inspect_bus_page inspect connections --group segments --page-number 1)
printf '%s\n' "$page"
ref=$(printf '%s\n' "$page" | python3 -c 'import json, sys
print(json.dumps(json.load(sys.stdin)["result"]["object"]))')
inspect_bus_page inspect tooltip "$ref"
inspect_bus_page inspect copy "$ref"
inspect_bus_page inspect show "$ref" --tab attributes
inspect_bus_page inspect connections "$ref" --group load --page-number 1
```

| 在示例中点击的位置 | 默认复制内容 | 分段与属性 |
|---|---|---|
| 加法器到 Split 的主干 | `sum[7:0]` | 只有 1 段接线，低四位通往 `y[7:4]`。选区仍覆盖整条 8 位总线，能查到高半段的 `high_only` 注释。 |
| Join 到输出的主干 | `y[7:0]` | 有 2 段接线，`y[7:4]` 来自加法器，`y[3:0]` 来自 `c`。这里不含 `high_only`。 |

点击接点本体时，`object.kind` 为 `wiring`，默认复制公共端信号。每次改选后重新执行示例，取得新的 `ref`。

| 读取内容 | 如何解释回执 |
|---|---|
| 对象和信号 | `result.object` 保留 `id`、`name`、`label`。对当前显示图中的合成主干、接点和共享扇出段，`inspect tooltip` 可返回 `result.signalIdentity`，其中 `title` 和 `kind` 描述信号，`primary` 用 `signalId`、`left`、`right` 标明已证实的声明范围。 |
| 分段来源 | `signalIdentity.segments` 最多预览 100 段，`segmentCount` 为总数。`--group segments` 专用于当前投影选区，从第 1 页起每页最多 100 段，按 `result.items` 和 `result.total` 读取。原有 `driver`、`load` 等连接行独立分页。 |
| 接线位置 | `width` 是段宽。若有 `position`，它表示从零开始的接线位置。实际位号看 `source`、`target` 中可用的范围。 |
| 复制 | `inspect copy` 默认返回 `copyName`，加 `--clipboard` 才请求写入浏览器剪贴板。要取原始对象字段，可在传回的对象中添加 `"field":"id"`，也支持 `name`、`label`。 |
| 无单一信号 | `primary` 为 `null` 时，`inspect show` 和逻辑连接查询返回 `AMBIGUOUS_OBJECT`，可先读分段。若 `copyExpression` 为 `true`，复制的是表达式，不能拿它当网名定位。无可复制内容时默认复制也会返回 `AMBIGUOUS_OBJECT`。 |

**带 `projectionId` 的对象仅供当前图、当前选区只读检查。** 切换选区、重建图、变更文档版本、模块、实例路径或侧别后，旧引用会返回 `STALE_REFERENCE`，应重新选择并读取。普通源对象仍按原规则查询。仅由选区证明的折叠信号可在该选区内用复制名回查，例如 `inspect show 'net:sum[7:0]'`。显示对象引用不会授予 `selection set`、`focus add` 或 `net route` 权限。此入口不适用于 Live Provider 跟踪、层次总览和跨层路径。

### 层次总览、渲染后端与跨层路径

先把下面的最小层次设计保存为服务器上的 `/work/run/hierarchy-demo.v`，或换成自己的多模块网表：

```verilog
module top(input a, output y);
  wire middle;
  child u_left(.a(a), .y(middle));
  child u_right(.a(middle), .y(y));
endmodule
module child(input a, output y);
  BUF_X1 gate0(.A(a), .Z(y));
endmodule
```

在已配对页面的 `ngb>` 提示符执行：

```text
use p1
design open /work/run/hierarchy-demo.v
module open top
display renderer canvas
view mode hierarchy-overview
viewport fit
```

总览显示当前模块的子模块实例与连线。`display renderer auto` 让工作台自动选择后端，`svg` 和 `canvas` 用于显式选择。切换后端保留当前阅读位置，`svg export <输出>` 仍输出 SVG。Compare 已 Apply 后，`view mode hierarchy-overview --side A` 只切换 A，省略侧别会切换两侧。叶模块不支持层次总览。普通 Whole 视图使用 `view whole`。

在浏览器中双击子模块的引脚可进入该实例并选中对应端口；双击内部端口可返回父实例并选中原引脚。多个父 occurrence 需要先选择实际实例；缺少模块定义的黑盒保留当前画布，并在 Process Log 记录 `hierarchy.pin-unresolved` warning。Compare 内的引脚跳转只改变被操作的一侧；Back/Forward 可恢复导航。

回到 `top` 后，下面的命令跨 `u_left`、`u_right` 追踪 `a` 到 `y`：

```text
module open top
path find top/ --cross-hierarchy
path add start top/a
path add end top/y
path apply --cross-hierarchy
path report boundaries
```

`path find --cross-hierarchy` 与 `path find --local` 只选择本次端点搜索范围，均保留当前草稿；两种选项不能同时使用。选定端点后，由 `path apply` 的范围选项提交实际查询。

`path find` 返回可用的层次端点；实际设计应使用它返回的端点键，保留完整 occurrence 路径以区分重复实例。`path draft` 查看当前草稿；已有端点时先用 `path remove start <端点>` / `path remove end <端点>` 移除，再添加新端点。`path apply --local` 切回当前模块范围，两种 scope 选项不能同时使用。Compare 的 `path` 命令可加 `--side A` / `--side B`。路径状态为 `no-path` 时表示没有符合查询的路径；部分结果、取消和真实失败应结合回执与 [Process Log](09-logging-workflows-and-faq.md) 区分，不能把任何非完整结果都当作成功。

### Liberty 大库加载与取消

在已启动服务的 **`ngb>` 提示符内**直接输入工作台命令。以下 `REQUEST_ID` 需替换为第一条加载回执中的 `requestId`，`1200000` 表示最多等待 20 分钟：

```text
use p1
liberty load /work/run/cells.lib.gz --async
job status REQUEST_ID
job wait REQUEST_ID --timeout 1200000
liberty status
```

在**另一个独立 shell** 中，用 `ngb cmd` 连接同一服务；状态文件路径应取自服务启动输出。下面与上述流程等价，二者任选其一：

```bash
ngb cmd --state-file "$HOME/ngb.state" --page p1 liberty load /work/run/cells.lib.gz --async
ngb cmd --state-file "$HOME/ngb.state" job status REQUEST_ID
ngb cmd --state-file "$HOME/ngb.state" job wait REQUEST_ID --timeout 1200000
ngb cmd --state-file "$HOME/ngb.state" --page p1 liberty status
```

`.lib` 使用相同命令。需要直接等待加载完成时，可将加载命令的 `--async` 换为 `--timeout 1200000`；若再次超时，仍可继续查询或等待原请求。`job status` 的 `executing` 表示仍在执行，`committed` 表示该次加载已提交。

中止当前库导入时，在 `ngb>` 内输入 `liberty cancel`；独立 shell 执行 `ngb cmd --state-file "$HOME/ngb.state" --page p1 liberty cancel`。也可在页面点击 `Settings → Liberty → Cancel import`。收起菜单不会取消导入；取消、读取中源文件变化或解析失败均保留此前成功加载的库，只有新库成功后才替换。

`liberty load` 及服务器选择器和 `files import` 识别出的 `.lib`、`.lib.gz` 在服务端分块处理。`.lib.gz` 应为单个 gzip 成员。若文件由多份压缩流拼接而成，请先解压合并，再压缩一次。源文件和解压后数据各限 **16 GiB**，提取的接口限 **64 MiB**。普通服务器文件每个上限 **16 MiB**，一批合计上限 **24 MiB**。详见 [Liberty 库教程](02-import-and-libraries.md#25-liberty-标准单元库lib)。

---

## 8.4 命令行启动参数与会话生命周期

### 常用启动示例

**通用源码单入口（Linux/macOS `./ngb` 与 Windows `.\ngb.cmd`，自动探测 Node 18+ / Python 3.6+，相对路径相对于调用目录）**：

```bash
./ngb start --netlist "./results/design one.v" --module top --focus u0 --no-open
# 自动化脚本可固定运行时（auto / node / python）：
NGB_RUNTIME=python ./ngb start --state-file ./results/ngb.state --no-open
```

```powershell
.\ngb.cmd --netlist "C:\EDA jobs\design one.v" --timing "C:\EDA jobs\timing one.txt" --module top --focus u0 --no-open
```

详细运行时选择与诊断说明见 [通用源码启动入口](../UNIVERSAL_LAUNCHER.md)。

**直接调用 Node.js / Python 3 / Windows 离线版**：

```powershell
node tools/serve.mjs `
  --netlist "C:\EDA jobs\design one.v" `
  --timing "C:\EDA jobs\timing one.txt" `
  --cell-config "C:\EDA jobs\cells.json" `
  --module top --focus u0 --fanin-depth 1 --fanout-depth 2 --no-open

NetlistGraphBuilder.exe --netlist design.v --module top --focus u0
```

```bash
python3 -u tools/serve.py --netlist "./results/design one.v" --module top --focus u0 --no-open
```

### 完整启动参数表

| 参数 | 说明 |
| --- | --- |
| `--netlist <path>` | 启动时自动加载的 Verilog 网表路径 |
| `--timing <path>` | 启动时自动加载的时序报告路径 |
| `--cell-config <path>` | 启动时自动加载的 version 1 `Cell Config` JSON 路径 |
| `--module <name>` | 启动后默认打开的模块名 |
| `--focus <instance>` | 启动后初始聚焦的单元实例名 |
| `--fanin-depth <0-99>` | 初始 `Focused` 视图的扇入扩展层数 |
| `--fanout-depth <0-99>` | 初始 `Focused` 视图的扇出扩展层数 |
| `--browse-root <dir>` | 服务器文件选择器允许浏览的根目录（可重复指定，默认按启动服务的用户权限访问，初始位置为启动目录） |
| `--[no-]interactive` | 是否在启动终端开启交互式 `ngb>` 提示符（默认在 TTY 下开启） |
| `--state-file <path>` | 会话状态文件路径（供 `status`、`stop`、`cmd` 与 `--replace` 使用） |
| `--replace` | 先安全停止 `--state-file` 中经身份校验的既有会话，再启动新会话 |
| `--parent-death` | 父进程退出时自动终止服务 |
| `--port <0-65535>` | 本地监听端口（`0` 由操作系统自动分配空闲端口） |
| `--no-open` / `--no-browser` | 仅启动服务，不自动打开浏览器 |

### 会话生命周期子命令（`start` / `status` / `stop`）

```bash
node tools/serve.mjs start --netlist ./results/top.v --port 0 \
  --browse-root ./results --state-file ./results/ngb-session.json --no-open
node tools/serve.mjs status --state-file ./results/ngb-session.json
node tools/serve.mjs stop --state-file ./results/ngb-session.json
```

- `start` 可省略以兼容传统直接传参；`stop` 严格依据状态文件校验目标进程身份后安全终止服务，绝不按端口盲目强杀无关进程（Node 新会话另支持经内核身份核验的 `--force` 强制停止）。
- **安全与凭据约定**：所有启动器仅绑定本机回环地址。含空格路径按 Shell 规范加引号。Windows 上请用启动当前会话的同一版启动器执行 `cmd` / `status` / `stop`，控制凭据保存在仅当前用户可读的私有会话目录中，正常 `stop` 时自动清理。

### 标准输出 `ready` JSON 协议

在管道、重定向或 `--no-interactive` 模式下，服务就绪后向 `stdout` 输出一行 JSON。`startup` 只含文件名与目标摘要。下面示例节选隐去了链接中的凭据。

```json
{"event":"ready","host":"127.0.0.1","port":4173,"url":"http://127.0.0.1:4173/?startup=1#startupIr=REDACTED","pairUrl":"http://127.0.0.1:4173/?startup=1#startupIr=REDACTED&ngb=REDACTED","startup":{"netlist":"design.v","module":"top","focus":"u0","faninDepth":1,"fanoutDepth":2}}
```

用 `--netlist`、`--timing` 或 `--cell-config` 启动时，`url` 含启动快照授权，`pairUrl` 还含页面配对凭据。状态文件中的地址不能代替完整链接。启动授权有效期为 10 分钟，期间重新打开或刷新启动页会读取同一快照。要使用磁盘上的新内容，可在工作台重新导入或重新启动服务。`--port 0` 以实际端口为准。Node 的 IPv6 与双回环模式使用 `http://[::1]:端口/`。

所有启动器都在 `ready` 前解析启动文件。文件不可读、解析失败或指定网表中找不到目标模块或实例时，启动器会报错退出。页面连接、附件应用和布局仍需单独完成。

---

## 8.5 EDA Tcl 辅助接口（`ngb.tcl`）

仓库的 `tools/eda/ngb.tcl` 提供 Tcl 8.5+ 封装，无需 Tcllib。Windows 离线包将它放在根目录，Linux 发行归档保留 `tools/eda/ngb.tcl`；经 CMake 默认安装后位于 `<安装前缀>/share/netlist_graph_builder/ngb.tcl`。先选用下面的 EDA shell 快捷接口，或用后面的底层接口显式管理多个会话。

### 在 EDA shell 中启动并操作工作台

```tcl
source /opt/eda/share/netlist_graph_builder/ngb.tcl
::ngb::ExportShellCommands
gui_start -binary /opt/eda/bin/ngb -netlist /work/run/hierarchy-demo.v -module top
# 在浏览器打开返回的配对 URL；SSH 场景先转发其中的监听端口。
gui_open_module top -wait
gui_focus u_left -fanin 1 -fanout 2 -wait
gui_load_timing /work/run/top.rpt
set selected [gui_get_selection -type instance]
gui_show_path -from {top/a} -to {top/y} -cross_hier -wait
# 全部操作完成后关闭服务：
gui_stop
```

本例按顺序执行，三个导航命令显式加了 `-wait`。默认异步调用返回请求 ID，同页同侧的新导航可能取代旧请求。旧批处理可设置 `NGB_SHELL_WAIT=1`。持有设计写锁时请使用异步调用，释放锁后再等回执，详见[第 11 章](11-shell-bidirectional-workflow.md)。

示例沿用上文层次设计，`gui_load_timing` 的报告需换成自己的文件，无时序报告时可省略该行。`gui_start` 返回配对 URL，检测 SSH 或 Linux 无 `DISPLAY` 时打印地址供本地浏览器打开。`-headless 0|1` 可覆盖检测，`-state <路径>` 可指定会话文件。重复启动同一受管理会话会返回现有地址，`-replace 1` 请求安全替换。

| 快捷接口 | 用法 |
| --- | --- |
| `gui_start` / `gui_stop` | 启动或停止默认会话 |
| `gui_open_module <模块>` | 打开模块 |
| `gui_focus <实例或net> -fanin N -fanout N` | 替换 Focused 根并设置扩展深度 |
| `gui_show_path -from <列表> -to <列表> ?-cross_hier?` | 设置并应用路径查询；省略 `-cross_hier` 使用当前模块范围 |
| `gui_load_timing <文件>` | 加载时序报告 |
| `gui_get_selection ?-type instance|net|port? ?-raw?` | 返回规范对象名列表；`-raw` 返回完整 Tcl 字典回执 |

`ExportShellCommands` 遇到已有同名全局命令会返回 `NGB COMMAND_EXISTS`；此时直接使用 `::ngb::gui_start` 等带命名空间的过程。更细的操作继续通过 `::ngb::Cmd $::ngb::defaultState ...` 调用，例如 `::ngb::Cmd $::ngb::defaultState display renderer svg`。多页时先用该接口执行 `page use p1`，或在每条底层命令显式传 `--page`。

### 显式管理状态文件的底层接口

| Tcl 过程 | 作用 |
| --- | --- |
| `::ngb::Start $binary $state ?option value ...?` | 启动服务并返回 URL，支持父进程退出自动清理 |
| `::ngb::Status $binary $state` | 查询服务进程状态 |
| `::ngb::Stop $binary $state` | 校验身份并安全停止指定服务 |
| `::ngb::Connect $launcherArgv $state` | 登记连接已有服务的命令行客户端，返回服务身份与协议版本 |
| `::ngb::Cmd $state ?--page ID? ?--side A/B? <group> <action> ?arg ...?` | 执行一次工作台命令并返回结果 dict，失败可用 `catch` 捕获 |

```tcl
source /opt/eda/share/netlist_graph_builder/ngb.tcl
set state [file join $::env(HOME) ngb-impl.state]
::ngb::Connect [list /opt/eda/bin/ngb] $state
set reply [::ngb::Cmd $state --page p1 design add {/work/run/macro cells.v}]
::ngb::Cmd $state --page p1 timing add /work/run/setup.rpt
::ngb::Cmd $state --page p2 --side B timing open /work/run/eco.rpt
```

---

### Debug 编辑与 Golden 诊断导出

页面默认禁止全部 `adjust` 命令，返回 `DEBUG_REQUIRED`，并在 Process Log 保留命令、请求与文档/Compare 侧及原始异常。需要调试时，在目标页面 URL 显式加入 `debug=1` 并重新加载；随后先执行 `adjust mode on`，再使用移动、尺寸、属性或引脚编辑命令。远程命令不能替页面开启 Debug，旧 Session/Golden 也不会开启它。Golden 恢复、SVG 导出、Route net 与 Reset view overrides 继续可用。

`adjust move <节点> <x> <y>` 使用绝对世界坐标，可提交负值、0 和 -0，不再钳制到第一象限或触发全图重基底。null、空串、布尔和非有限坐标返回 `INVALID_ARGUMENT`；派生空间索引 key 已无法安全表示时返回 `geometry.spatial-index-invalid`（例如 ±1e20），原图/覆盖/相机不提交。±1e6 仍属于有效坐标范围。拒绝记录沿用该条远程命令的 operation/requestId，Log 详情及 JSONL 保留原异常，不由纯索引函数重复记录。

`golden save <输出>` 在普通页面保存恢复所需的精简 Golden。需要导线几何、完整差异、质量比较和 SVG 快照时，使用 `golden save <输出> --diagnostics`；目标页面必须已显式开启 `debug=1`，否则返回 `DEBUG_REQUIRED`，不会生成诊断文件。该选项无需开启 Adjust，也不会改变普通保存的默认行为。两种 Golden 都写出实际布局策略（含 topPadding=0），不保存相机，加载后 Fit；均可由普通页面加载，旧 v1～v5 完整存档继续兼容。

`layout spacing` 仅接受 `--cell <值>`；已移除无实际路由消费者的 `--wire`。

例如，在已开启 `debug=1` 的目标页执行以下步骤，将示例的 `u_left` 移到负坐标，再检查 camera 和日志：

```text
use p1
adjust mode on
adjust move cell:u_left -240 -160
viewport fit
viewport get
log list --level error
```

移动使用现有网格及引脚吸附规则，最终坐标可能有小幅吸附。若命令失败，从 `log list` 回执取条目序号执行 `log detail <序号>`，核对该请求的 operation、requestId、文档/side 及 `error`；用 `log export /work/run/ngb-errors.jsonl` 保存同一份诊断。重新加载 Debug 页面后页号可能改变，先用 `pages` 确认目标页。

Netlist 的 `design open` 或文本替换加载把兼容留白 topPadding 归零，保留 Cell spacing 等有效偏好；实际 `design add` 和 Compare A/B 追加继续保留当前 p，模块切换、Focused、Compare 与 Reset 也不重置它。启动时指定 moduleName 只是导航目标，不是恢复旧会话的请求。旧 Session/Golden 缺策略或 padding 时补旧 160，显式值仍按旧转换和 0～800 范围处理。新会话和两种 Golden 明确写实际 p；没有新增 padding 命令或控件，Debug 门禁不变。

`viewport get` 的 viewBox 可包含负原点。`viewport pan` 仍以 CSS 像素为增量，`viewport zoom` 仍以倍率比例缩放，`--at` 为目标容器内的 CSS 坐标。Compare 同步开启时，另一侧采用相同屏幕增量/倍率和相对锚点；到边界时取两侧共同可执行的比例，不复制 raw transform。相机重投影后的小 raw scale 可继续平滑缩放，不会跳回旧下限。

## 选区事件回调

`StartGui` 管理的会话支持 Tcl 8.5+ 非阻塞选区订阅；无需 Tcllib，也不轮询 `selection get`：

```tcl
proc selection_changed {event} {
    puts [dict get $event objectRef]
    # 使用 canonical objectRef 查找工具对象；不要把网表名称当 Tcl 代码执行。
}
::ngb::OnSelection $::ngb::defaultState selection_changed
# 退出订阅；可重复调用。Stop 也会释放连接及重连定时器。
::ngb::OffSelection $::ngb::defaultState
```

事件含 `eventId`、`type=selection.changed`、启动器 `sessionId`、`pageId`、`side`（空值/A/B）、
`documentRevision`、canonical `objectRef` 和 `occurrencePath`。选区清空时 `objectRef` 为 null；
Tcl JSON 解码将 null 表示为空字符串。总线区间保留在 ObjectRef 的 `localId` 中。
Live Provider 选区另带可选 `sourceScope`：`documentId/designId/sourceRevision/moduleName/rootModuleName/occurrencePath`。
实际源对象另放在 `sourceScope.reference`（Provider ObjectRef）；原 UI ObjectRef 保持不变。
显式 `reference=null` 表示展示接点没有宿主对象，宿主桥正常跳过；缺字段表示没有提供来源证明，不能当兼容入口放行。
它从该次提交的源上下文捕获；Node、Python 与 native 启动器校验其版本、模块和路径与选区一致后原样透传。
普通文件事件可省略它；宿主 Provider 选区桥必须拒绝缺失的来源，不能稍后读取当前活动侧替代历史事件的来源。
80ms 内连续提交合并为最后一个选区；hover、平移和缩放不发选区事件。

Tcl 和 Python 客户端共用 `GET /api/workbench/events?topics=selection,revision,page,job` 订阅选区、页面和任务事件。请求必须来自回环地址，
使用现有配对凭证 `Authorization: Bearer …`，浏览器 Origin 必须匹配本服务。
令牌不放在 URL、state 或日志中。断线重连用 `Last-Event-ID` 补发最近 128 条已发布事件；
没有订阅者时不采集选区。长时间断线后，普通源对象用 `selection get` 查询当前状态。若选中的是总线投影主干或接点，可用 [`inspect connections --group segments`](#只读检查当前选中的总线主干和接点) 重新读取当前选区。
Live Provider 的版本变更通过独立的 `/api/provider/events` 接收。

`OnSelection` 依赖 `StartGui` 缓存的会话凭证。仅用 `Connect` 打开的 state 不包含该凭证，
调用时返回 `NGB EVENT_SESSION_REQUIRED`，可继续使用既有 `selection get`。
回调抛错不会阻塞 Shell 或重连；断线及回调错误有界去重，`OffSelection` 释放句柄。

## Live Provider 接入

启动器支持可选 `--provider http://127.0.0.1:<port>`，或 IPv6 字面地址 `http://[::1]:<port>`。
上游凭证由 `NGB_PROVIDER_TOKEN` 环境变量或继承的 `--provider-token-fd N` 提供；
不接受明文 `--provider-token`，也不把凭证放到 URL、state、浏览器配置或日志。
启用后打开的页面带公开布尔参数 `provider=1`，使用现有配对会话访问本地代理。

Provider 需实现[公共数据契约](../design/live_data_provider_contract_v1.md)，固定上游路径为 `/rpc`、`/events`。
本地 `/api/provider/config`、`/api/provider/rpc`、`/api/provider/events` 都要求配对 Bearer、回环与同源校验。
代理不解析网表，不跟随重定向；每次 RPC 限 32 MiB/15s，最多 8 个并发查询。
前端独立校验 DTO、响应 ID、设计/版本/模块/实例路径，并在取消时发送 `design.cancelRequest`。

来源声明 `lazyModuleGraph`，或支持 `hierarchy` 且模块数超过 64 时，工作台先取顶层目录首页，再按需读取模块或局部图。来源支持 `searchObjects` 时，Single 的顶部搜索覆盖当前版本和顶层范围。建议先搜索，再用 `Focused` 或 `Show Path` 查看局部逻辑。

向下滚动搜索结果会加载下一批。`More available` 表示还有后续结果，若显示 `Load more` 也可直接点击。加载失败时点 `Retry`。遇到 `Partial results` 或 `Search limit reached` 时，已加载数量只代表当前可查的部分，请补充实例路径或更具体的名称后重试。

其余来源在启动时加载有界的模块定义快照（最多 256 个模块）。两种方式都直接转换为不可变 Netlist IR，不生成 Verilog。Provider 原始引脚方向经共享图和层次模板边界消费，
显式用户方向覆盖仍优先。查询失败、busy、取消或过期结果保留已显示文档；
错误详情保留安全调用栈与上下文，不导出损坏 JSON 的正文片段。

Provider 文档有页面内导航历史，但没有可离线恢复的源文本，因此不伪造 Session 源文件。
普通文件替换仍可用；向当前 Provider 快照追加文件或合并至 Compare 侧会返回
`provider.mixed-source-append`，保留原状态。跨版本 Compare 使用独立、协商启用的历史快照扩展。

在层次树中点击 `Expand` / `Load more` 可按 canonical occurrence 分页浏览。
路径分量中的 `/`、方括号和转义名不会被显示文本拆分。Focus 与路径查询共用数据来源的有界子图请求。
底部 Live 状态显示当前设计/revision；`Refresh timing` 更新当前 occurrence 的时序标注，保留布局和阅读视口。
新 revision 的事件只显示可用版本，并立即停用旧时序指标及关键红标，不自动替换正在阅读的设计。
此时先点击 `Refresh design` 明确装载新版本，再刷新对应时序。时序的 corner/mode/unit 以 Provider 能力声明为准；
不提供 STA 的来源不显示时序刷新按钮。刷新查询失败时保留已展示内容，可在 Log 查看原异常并重试。

开发者可用独立标准库工具 `tools/mock_eda_provider.mjs` 测试无 Verilog/Timing 文件的实时链路。
可选真实综合参考位于 `examples/yosys_adapter/`；它需要既有 Linux Yosys，不进入默认单测或 Windows 离线包。

Provider 声明 `revisionSnapshots` 时，底部 `Snapshots` 打开历史目录；分别选择 A/B revision，并填写共用的 canonical module、root 和 occurrence path。两侧来源、布局与渲染全部准备完成后才一起提交；取消或查询失败保留旧视图。大模块沿用 Search-first，区域按钮按需进入双侧 Focused。

Compare 映射面板显示增、删、替换、重连、局部重构五类区域；多对多区域保留成员集合。可选 JSON 映射失效时记录 `compare.mapping-partial` 并回退结构启发式。界面始终注明“非形式化等价证明”。同 corner/mode/原单位且源绑定有效时显示两侧各自最差路径 Slack 与数值差；缺少 STA 时不生成差值。历史只保存源 scope，保留版本不可用时保持当前画布。退出后原 Single 来源、选区和相机继续有效。

完整操作、公开 JSON 格式及虚构 C++/Python 接入见[第 10 章](10-live-snapshot-adapter.md)，扩展 wire schema 见[历史快照契约](../design/provider_snapshot_extension_v1.md)。可选验证入口为 `npm run test:yosys-adapter`、`npm run test:mapping-compare`。

维护验证入口为 `npm run test:provider-security`、`npm run test:provider-browser` 和 `npm run test:live-provider`；
前者可通过 `NGB_NATIVE_BINARY` 加入原生启动器，后者需现有 Playwright/Chrome 测试环境。
这些可选开发依赖不进入运行时或离线发布包。

> 下一章：[9. Process Log、终端日志、推荐工作流与常见问题](09-logging-workflows-and-faq.md)
