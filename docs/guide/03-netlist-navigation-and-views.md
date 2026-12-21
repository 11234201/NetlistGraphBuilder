# 3. 网表浏览、搜索、层次导航、Focused 与重收敛分析

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[2. 导入设计、多文件合并、Liberty 库与 Cell Config](02-import-and-libraries.md)

本章介绍网表工作区的模块层次导航、全局搜索、画布交互、Inspector 详情与跨层连接追踪、`Whole` / `Focused` / `Search-first` / `Hierarchy Overview` 视图，以及当前子图的重收敛路径分析。

---

## 3.1 模块选择与层次树导航

### 选择模块与层次树（`Navigator → Hierarchy`）

- 点击顶部 `Navigator` 打开左侧面板，在 `Hierarchy` 页签可按模块名或实例名筛选并点击切换模块（也可通过全局 `Search` 检索模块）。
- 选择实例后会保留筛选词。用 Enter 打开一行，按 Tab 可继续查看下一行。若目录已截断，筛选只检查列出的实例。点击 `Search design` 会把关键词带入全局搜索。实时目录还可能有尚未展开的分支或未读完的分页。
- 层次树普通项显示 `instance : module`，顶层根节点仅显示模块名。当前激活节点高亮，上下文栏与树标题按 `module @ instance / child` 显示实例路径。转义实例名中的斜线属于名称本身，例如 `leaf @ u/0` 表示一个实例，`leaf @ u / 0` 表示两层实例。
- **有界展开保护**：为防止递归例化或超大规模层次耗尽内存，层次树最多展开 **2000 个节点、最大嵌套深度 64 层**；达到上限时显示 `More instances omitted`，遇到递归引用时标记 `cycle`（仅为显示保护，不代表解析出错）。
- 层次树中的 `cycle` 表示 module 的递归例化；实例间线网形成的信号反馈环按 [Whole/Focused 视图](#35-wholefocused-与大图-search-first-视图) 浏览，不属于这一层次标记。
- 当某子模块被多处例化且仅按模块定义名打开时，系统不会盲目猜测父实例，而是在 `Hierarchy` 中提供显式实例选择器（Occurrence chooser）供用户指定实例路径。
- 打开模块定义时，树中的各个实例都保持未选中。选定路径后，只有对应行高亮。层次树和下方实例选择区共用筛选框。目录截断时，提示中的数量只统计已列出的实例。

### 双击进入子模块（`hinst` 钻取）

当画布中的子模块实例（Hierarchical instance，简称 `hinst`）引用了当前网表中真实存在的 `module` 定义时，**双击该实例**即可直接钻取进入对应的子模块实例上下文。真实子模块的端口方向严格取自其自身 `module` 端口声明。

在 Compare 双击实例本体，只进入该侧的子模块。按 `Alt+Left` 可返回原位置。如果从模块定义打开，且层次树只列出部分实例，点击前请核对 `Choose a parent occurrence` 提示。即使只列出一个候选，也需要确认父实例。点 `Cancel` 保留原视图。

双击实例引脚时也会先确认父实例，再定位子模块端口。对话框中的 `Filter listed occurrences` 只筛选本次列出的路径，保留左侧层次树的筛选词。长列表中可按 Tab 移到候选，再按 End 定位最后一条，按 Enter 确认。

若不同顶层都有同名实例，可将鼠标悬停在层次摘要上核对完整路径。由 `topA / u` 切到 `topB / u` 时，旧实例的 `Show Path` 不会随之启用。

### 沿引脚进入子层、沿端口返回父层

在 `Inspector → Connections` 也可以沿 `Parent occurrence` 的链接跳转。先核对左侧的子端口位号，再点击右侧与它相连的父层网。Compare 只切换当前一侧，可用 `Alt+←` 返回。无法确认位序的接线会显示原因。

- **双击子模块的具体引脚**：进入该实例，并选中、定位子模块内对应的端口及连接。双击实例本体则按模块钻取，不指定某个引脚。
- **双击子模块画布中的端口**：返回父层，定位父实例的对应引脚及相连线网。仅按模块定义打开、存在多个父实例时，会弹出 `Choose a parent occurrence`，需选择实际实例；已在顶层时保持当前视图。
- 目标模块较大时，先打开对应端口附近的 `Focused`，不强制绘制整图。Compare 中只切换发生双击的 A 或 B 侧，另一侧保留自己的模块与画布。
- 没有模块定义的黑盒或无法证实的跨边界连接不会猜测目标；当前画布保留，可在 `Log` 查看 `hierarchy.pin-unresolved`。成功跳转记入视图历史，`Alt+Left` 可返回。

**跟做：沿同一个引脚往返。** 打开 [`examples/module_hierarchy_demo.v`](../../examples/module_hierarchy_demo.v)，选择 `hierarchy_demo_top`。双击 `u_compute_left` 的输入引脚 `a`，应进入 `compute_cluster @ u_compute_left` 并选中端口 `a`；再双击该端口回到顶层，`u_compute_left` 的对应引脚和连接保持选中。按 `Alt+Left` / `Alt+Right` 对照两个实例上下文。

### 统一视图历史（View History）

上下文栏的 `←` / `→` 按钮（快捷键 `Ctrl+Z` / `Alt+Left` 后退，`Ctrl+Shift+Z` / `Ctrl+Y` / `Alt+Right` 前进）事务化记录并恢复以下状态：

- 当前模块与层次实例路径（Occurrence breadcrumb）
- 视图模式（`Whole` / `Focused` / `Search-first` / `Hierarchy Overview`）
- 连接显示模式（`Buses` / `Bits`）
- `Focused` 根节点集合（roots）与 Fanin / Fanout 深度
- 当前选中对象（Selection）与视口缩放平移（Pan / Zoom）
- 已提交的手工校准（Overrides），以及 Compare 两侧各自的选中项、Focused roots、视口与 Output cone 状态

后退后执行新的视图操作会自动裁剪原有前向分支；导入新设计时清空旧历史栈。焦点在文本输入框内时不拦截浏览器原生撤销。

---

## 3.2 顶部全局搜索

顶部搜索框支持跨模块检索 `Module`、`Port`、`Net`、`Cell instance` 和 `Cell type`。已载入工作区也可按目标名称、运算符或表达式文本检索算子。每条结果标注类别、名称与所属模块。

**键盘操作**　非编辑状态下按 `/` 聚焦搜索。用 `↑` / `↓` 逐项移动，用 `PageUp` / `PageDown` 按可见范围移动。按 `Enter` 激活当前候选，按 `Esc` 收起，点右侧 `×` 清空。

在结果框里向下滚动可继续看后面的命中项。Compare 只查已应用的 A、B 模块，遇到同名结果先核对侧别。Live 单图搜索会按需加载后续结果，状态提示见[第 8 章](08-remote-workbench-and-eda.md#live-provider-接入)。

看到 `Partial search` 时，先核对提示中的侧别或表达式索引限制。已显示的结果仍可打开。索引恢复后点 `Retry` 可重新查找当前关键词。表达式数量超过 20,000 时，该模块的表达式索引会跳过，仍可按单元名、网名或端口名搜索。

**激活与聚焦行为**：

- **点击结果主体或按 `Enter`**：
  - 若目标对象**已在当前画布中绘制**，仅选中并将其居中定位，**不修改**现有 Focused roots。
  - 若目标单元或端口**未在当前画布中绘制**（例如处于 `Search-first` 空画布或当前 `Focused` 范围外），自动进入 `Focused` 视图并将该对象**追加**到现有 Focused roots 集合。端口与线网同名时，选择 `PORT` 可直接定位端口，即使它没有连接。已启用 `Show Path` 时，路径外的目标仍需显式添加为起点或终点。
- **点击结果右侧 `Add…`**：
  - `Add to Focused`：无论是否已绘制，均显式追加至 Focused roots（已存在则不重复添加）。
  - `Add as start` / `Add as end`：直接将其加入 `Show Path` 起点或终点（见 [6. Show Path 路径追踪与逻辑级数](06-show-path.md)）。
- **跨模块结果隔离**：激活其他模块的搜索结果时，先切换至目标模块工作区，原模块的 Focused roots、选中状态与手工微调不会串入目标模块；若目标模块此前已访问过，自动恢复其自身状态。

---

## 3.3 画布交互与居中放大

### Buses / Bits：先看总线，再展开连接细节

选中带多位连接的单元，在 `Connections → Pin signals` 找到引脚。点击 `Signal` 列的链接可选中对应线网或范围，点击 `Connected` 列可定位对端。遇到拼接、重复接线或多个槽位时，展开 `Bit mapping` 查看每一项。长表上方的 `Parent occurrence ↓` 可直接跳到父层接线。

引脚较多时可以直接从第 100 行滚到第 101 行。也可以在列表底部的 `Go to` 中输入 `101` 并按 `Enter`。行号从 1 开始，例如按 `P0`、`P1` 依次列出引脚时，第 101 行对应 `P100`。`Attributes` 也能查看原始引脚和位宽，两个页签分别保留阅读位置。

在 `Inspector → Connections` 选中整段总线后，每行信号链接只选中该行覆盖的范围。例如选中 `a[7:0]` 后，接收端使用 `{a[7:6],a[2:1]}`，可分别追踪这两段。点击具体引脚位时，状态栏会注明逻辑位号和对应的共用引脚。开启 `Show aliases` 可查看中间的赋值节点。

**从运算结果追到拼接输出**　例如 `assign sum=a+b`，再把 `sum[3:0]` 和 `c[3:0]` 拼成 `y[7:0]`。隐藏赋值别名时，依次点击三段线。

| 点击位置 | 标题和复制结果 | 怎么核对 |
|---|---|---|
| 加法器到 Split | `sum[7:0]` | 在 Attributes 查看声明范围和加法表达式 |
| Split 到 Join 的上半段 | `y[7:4]` | 在 Connections 的 Signal sources 查看 `sum[3:0]` 对应的目的位 |
| Join 输出 | `y[7:0]` | 高半段来自求和，低半段来自 c。表达式的 Applies to 只覆盖 `y[7:4]` |

点 Split 或 Join 本体可查公共端与各抽头的对应关系。展开 `Pin mapping` 查看引脚，沿 `Expression drivers` 返回运算单元。同一抽头接到多个 Join 时，用接收实例和引脚区分去向。声明注释按所选位段列出，另列补位、驱动冲突及缺驱动的范围。

复制信号后可在同一模块搜索。搜索 `sum[3:0]` 会找到上半段分支，低半段 c 不会被选中。切换到 Bits 后，只有公共端可见、没有实际接线的范围会取消选择。若引脚直接接 `{a, b}` 且没有共同声明，`Copy expression` 复制表达式。仅有显示端点证据时保留 `Display segment`，没有可复制的唯一信号。

在 `Settings → Display → Connections` 选择 `Buses` 或 `Bits`：

- **`Buses`（默认）**：用粗线和范围标签表示多比特连接，例如 `a[7:0]`。需要分流时显示 **Split** 抽头，需要拼接时在目标端前显示 **Join**；不能证明为同一连续信号的主干显示总位宽，例如 `12 bit`。
- **`Bits`**：展开预算允许的连接位，便于查看单个位的驱动、负载与交叉接线。超出位细节预算时保留可用紧凑连接并给出诊断；选择 `Bits` 不保证每根宽总线全部展开，也不会把加法、乘法等算子综合成门电路。

**为什么声明了 16 位，图上只看到 `y [7:0]`？** 如果只有低 8 位接到顶层输出，高 8 位没有驱动且无人读取，Whole 会省去这些孤立的占位线。点击带小三角的输出端口，在 Inspector 里核对 `Declared width`、`Visible`、`Driven` 和 `Undriven`。搜索 `y[11]` 并选择当前模块的 net，或在 Connections 中点击该位，可以进入 Focused 查看缺驱动端点。点 Whole 返回。

如果子模块接出完整的 16 位，Split 上的空抽头 `[15:8]` 表示源端那几位没有负载。若实例直接写成 `.y(y[7:0])`，则检查子模块引脚上的 `output · truncate · 16 → 8`。两种写法都保留输出方向。

实例引脚上的宽拼接与嵌套复制也会保留紧凑来源、位宽和重复关系。例如 `{2{{3{a}}, b}}` 中的 `a` 重复 6 次、`b` 重复 2 次；达到逐位展开预算时，仍应结合 Inspector 检查紧凑范围与诊断，不能以可见导线条数判断真实连接数。

Single 与 Compare 分别保存连接模式；在 Compare 中切换当前控件会更新 A/B 两侧。成功切换记入视图历史，可用 `←` / `→` 返回。切换需要重建显示图与布线时，等待底部状态栏完成；失败时保留上次提交的画布与连接模式，可在 `Diagnostics` 和 `Log` 查看原因。范围或预算诊断表示已知边界，不能据此认定某位没有连接。

**动手练习：区分源位序与目的信号。** 通过 `File → Netlist + Timing → Paste netlist…` 导入以下内容，或保存为 `.v` 后用 `Open design…` 打开：

```verilog
module bus_walk(input [7:0] a, input [3:0] b,
                output [7:0] swapped, output [11:0] joined);
  assign swapped = {a[3:0], a[7:4]};
  assign joined = {a, b};
endmodule
```

1. 在 `Settings → Display` 取消 `Show aliases`，选择 `Connections → Buses`，然后点击 `Fit view`；标签太小时用滚轮放大。
2. 找到输入 `a` 旁的 Split。抽头位号描述 **源端 `a` 的位区间**，分支信号名可以是 **目的端 `swapped` 的区间**。本例应按下表连接，不能把两边相同的数字直接配对。

   | Split 源位区间 | 分支目的信号 |
   | --- | --- |
   | `a[7:4]` | `swapped[3:0]` |
   | `a[3:0]` | `swapped[7:4]` |

3. 点击 Split 节点的空白命中区，在 `Inspector → Connections → Bus Split / Bit mapping` 核对 `Bus bits`、`Signal` 和 `Connected`。点击抽头位号或分支导线则选中对应信号范围，可继续追踪其驱动与负载。

   Focused 保留输入总线的原始位宽。标为 `Outside view` 的位只连接到视图外的负载，画布省略这些抽头，切回 Whole 可查看连接。`Not routed` 表示该连接已关闭布线，可用 `Route net` 恢复。标为 `Unused` 的位在整个模块中没有负载，画布保留空抽头。连续 8 位及以上的空闲位在位序明确时合并显示。

4. 点击 `joined` 前的 Join。`Bus Join / Bit mapping` 中的 `Bus bits` 按 **目标端** 排列：`joined[11:4]` 来自 `a[7:0]`，`joined[3:0]` 来自 `b[3:0]`。表中的 `Signal` 可能沿用 alias 后的目的名称，用 `Connected` 一起核对真实端点。
5. 选中 Split 或 Join 本体，按 **F** 或点击 **Zoom to selection** 将它居中。Single 和 Compare 都支持定位，接线对象不能加入 Focused roots。切换 `Bits` 对照逐位连接，原接线对象消失时会清空其选区。导出的 SVG 使用同一套位号和连接展示，导出步骤见 [4.6](04-layout-routing-and-adjust.md#46-导出-svglayout-golden-与状态恢复)。

### Gate symbols：外形与实际引脚侧向一起切换

在 `Settings → Display → Gate symbols` 选择 `Rectangles` 或 `Conventional`。普通 MUX 与 RTL 三元表达式在前者中使用矩形、选择端从左侧接入，在后者中使用梯形、选择端从顶部接入；已验证的 GTECH / 明确预映射 MUX 在两档均为顶部选择端。切换影响实际布线，等待新图提交后再核对引脚。

具有相应来源和已验证接口的算术、比较、移位及多比特位运算可使用圆形记号，如 `+`、`×`、`<<`；未知或接口不完整的候选保留矩形，并标出 `unverified` 或 `interface mismatch`。具体来源与宽度依据见 [Inspector](#34-inspector-页签与跨层连接追踪)。

### 缩放、平移与居中

- **滚轮缩放**：以鼠标指针为中心缩放画布。系统根据画布实际宽高动态提升超宽/超高图的最大放大倍率上限（保证典型 `220px` 宽度的单元可放大至约 `440px`）。
- **拖拽平移**：在空白区域按住鼠标左键拖动；SVG 与 Canvas 都按实际屏幕位移平移。**拖拽平移不会取消当前已选中导线或单元的高亮**，方便沿长线网拖动追踪；单击空白处才清除选中。
- **低倍率细节隐藏（LOD）**：缩放倍率低于 `0.65` 时，自动暂时隐藏普通单元标题、引脚名、线网标签、单元元信息与时序文字；输入/输出端口名称继续显示，便于定位图的边界。放大后恢复细节；仅收起或恢复左右面板会保留当前缩放和细节状态。
- **`Fit view`**：将当前 Single 图或 Compare A/B 两侧图完整适配至可视窗口中央。
- **`Zoom to selection`（快捷键 `F`）**：
  - 对象已在当前画布绘制时，将其居中放大至稳定阅读尺寸（单元约 `320px` 视觉宽度），不改动 roots；线网定位至可见连接路径。
  - 单元不在当前局部图时，先以它建立 `Focused` 局部图再居中定位。
  - Compare 模式下同样支持定位可见端口（开启 `Center match on click` 时两侧同步居中匹配端口）。

---

## 3.4 Inspector 页签与跨层连接追踪

单击画布中的 Cell、表达式算子、Port 或 Wire 后，右侧 Inspector 显示对象摘要（含完整名称、复制按钮与 Single / A / B 来源），默认通过前四个页签分层展示信息，Debug Adjust 激活后追加第五页签：

1. **`Connections`**：
   - **Cell**：列出各引脚方向、连接的线网及相邻驱动/负载端点。
   - **Port**：列出端口方向、内部连接线网及相邻单元。
   - **Net**：列出驱动源（driver）、负载（loads）与路径端点；真实可布线 net 提供 `Net routing` 开关，派生范围和合成接线主干不提供该开关（详见 [4.4 指定 Net 不布线](04-layout-routing-and-adjust.md#44-指定-net-不布线net-routing)）。
   - **Split / Join**：列出接线对象的 `Bit mapping`，按源端或目标端位序逐项对照信号及相邻端点。
   - **FANOUT**　多个负载经过 Join 时，按接收实例和引脚区分同名抽头。若只显示对端数量，先点数量查看所有负载。点链接定位对应的 Join，再从 `Bit mapping` 核对位段或跳到接收端。
2. **`Attributes`** 按来源列出实例、引用模块、端口或线网的注释。选中线段时只显示整根声明及与该线段相交的记录。折叠 `assign` 后可按目标和行号区分别名来源。`Multiple values` 表示同一目标和类别下有同键异值记录，界面保留所有值。单元类型、分类、推断来源及显示覆盖见顶部摘要，转换与诊断见 `Definition & inference`，展开 `Inference details` 查看补充证据及 Liberty 函数原文。
   长注释区可按键名、值或来源筛选。`Navigator → Design` 中的模块注释也能滚动和筛选。在 Compare 中先核对 A、B 标记，再查看各自的注释。
3. **`Analysis`** 的 `Traversal` 列出直接扇入、扇出和可达节点。普通对象按完整模块统计，`Outside view` 表示邻居在当前视图外。显示用的扇出 Hub 按展示图统计。节点数排除起点，深度取沿该方向到各节点的最短跳数的最大值。`Related reconvergence` 仅列当前可见范围内的见证路径关联。
4. **`Timing`**：展示对象引脚时序、徽标方位定制与缺时序漏配诊断（详见 [5. Timing 时序标注与 Compare 双模块对比](05-timing-and-compare.md)）。
5. **`Adjust`**：仅在显式以 `?debug=1` 打开页面并开启 `Debug: Adjust` 后显示，用于编辑单实例尺寸、显示属性与引脚方向覆盖（详见 [4.5 Adjust 手工校准](04-layout-routing-and-adjust.md#45-adjust-手工校准)）。

### 动手查看表达式与 GTECH 算子

导入下面的结构化网表，无需先加载 Liberty 或自定义 Cell Config：

```verilog
module operator_walk(input [7:0] a, b, input s,
                     output [8:0] sum, output [7:0] mux, gtech_sum);
  assign sum = a + b;
  assign mux = s ? a : b;
  ADD_UNS_OP u_add(.A(a), .B(b), .Z(gtech_sum));
endmodule
```

1. 在画布选中 `sum` 对应的 `+` 算子，或在顶部搜索 `sum` 后选择类别为 `expression` 的结果。打开 `Inspector → Attributes → Definition & inference`，可看到 `Expression` 为 `a + b`、`Target` 为 `sum`，以及原始源码的行列位置。
2. 展开 **`Inference details`** 查看完整证据。本例 `Widths` 为 `self 8-bit · evaluation 9-bit · connection 9-bit`：`self` 是按操作数自身得出的宽度，`evaluation` 包括此处赋值上下文要求的求值宽度，`connection` 是连接目标宽度。摘要还列出输入的 `zero-extend`；其他表达式可能有截断、符号扩展或未知宽度，需按实际记录解释，不能只凭输出位宽判断内部运算。
3. 选中实例 `u_add`。其 `Origin` 显示 `GTECH operator`；详情保留 `Original type = ADD_UNS_OP`、命中的 `Profile`、`Interface`、`Confidence`、源码位置，以及各 `Pin` 的方向、角色、`actual` / `formal` 宽度和 signed 信息。`actual` 来自实际接线，`formal` 来自接口证据；没有证据的项会显示 unknown。
4. 选中 `mux` 表达式，再切换 `Gate symbols` 两档，观察 `s` 的真实接入侧向；回到 `Attributes` 仍可查看原三元表达式与宽度。这与 `u_add` 的精确 GTECH 类型来源分开记录，不能因外形相似便推定来源相同。

算子识别依据受支持的语法、精确类型或接口 profile；任意含 `ADD`、`MUX` 等字样的自定义类型不一定通过验证。已加载的模块定义、用户单元定义、Liberty 和内置库事实仍按其优先级生效。遇到 `unverified`、`mismatch`、`Width status = unknown/conflict` 时，先查看 `Diagnostic` / `Reason`、引脚角色与原连接，再按 [2.6 Cell Config](02-import-and-libraries.md#26-cell-config自定义单元类型配置) 补充有来源的定义。可证明的结构连接继续保留；`verified` 表示接口证据通过，不表示完成了功能仿真或等价验证。本工具也不执行完整行为级 RTL，语法边界见 [2.4](02-import-and-libraries.md#24-支持的-verilog-语法与注释属性)。

### 沿连接追踪多个目标

滚动时对象摘要和页签保持可见。以输出引脚连接 21 个负载为例。

1. 在 `Connections` 的长表中，若有方向选择器，选 `Outputs` 限定输出引脚，选 `All` 恢复全部。筛选框可输入引脚名、网名或接收端名称。
2. 点 `21 loads ›` 在右栏查看负载。若当前文字只匹配一个负载，父行会显示 `1 / 21 loads ›`。进入后可直接查看该负载，清空筛选可看全部。`Traversal → Immediate` 里成组的目标也可按数量打开。
3. 在明细中点 `← Back to …`，或让焦点停在列表行上按 `Esc`，返回刚才的引脚。短的 `Bit mapping` 可在行内展开，长映射会在同一栏打开。
4. 点具体对象链接可沿连接继续追踪。已绘制的目标会居中选中，局部图外的目标会扩展或建立 `Focused`。用 `Alt+Left` 回到刚才的对象和来源列表。直接在画布上另选对象时，新列表从头显示。

### 本层连接与跨父层连接（Current module vs. Parent occurrence）

`Inspector → Connections` 将连接严格区分为两个区域：

1. **`Connections / Current module`**：仅展示当前模块定义内的引脚、线网、驱动与负载。欲进入子模块内部，直接双击该 `hinst`。
2. **`Hierarchy / Parent occurrence`**：带强调底色与 `Parent` 徽标，**仅当选中对象连接到当前模块边界端口，且当前模块处于明确的父层实例上下文（经由 `Hierarchy` 树或双击 `hinst` 进入）时显示**：
   - 顶层模块无父实例，不显示此区。
   - 点击带 `Parent` 标记的父层线网或单元时，系统自动切换回父层实例上下文，清空原层级 Focused roots，并以该父层对象建立新的 `Focused` 视图。

---

## 3.5 Whole、Focused 与大图 Search-first 视图

### Whole（整图视图）

渲染当前模块的全部端口、单元与线网。中小型模块（`≤ 500` 单元）默认打开 `Whole`；大型模块可在需要宏观浏览时显式点击上下文栏 `Whole`。

### Hierarchy Overview（层次框图）

模块包含已定义的直接子模块时，点击上下文栏的 `Overview`。也可在大图的 `Search-first` 占位页点击 `Open Hierarchy Overview`，先查看本层主端口、子模块实例与它们之间的连接。模块框显示实例名、引用的模块名和子模块规模。已有边界时序数据时，可查看最差 Slack。

- **实线**表示直接连接，包括经过 `assign` 别名或纯接线 Split / Join 的连接。多位输入接到同一子模块的不同引脚时，每个引脚各有一条分支。单比特分支标出源位号（如 `[2]`），多位分支显示合并位宽。点击分支可在 Inspector 核对目标引脚和完整信号名（如 `data[2]`）。
- **虚线**表示信号经过本层胶合逻辑，例如缓冲器、组合门或寄存器。标签给出信号数、估算位宽和经过的最少与最多胶合级数。
- 点击虚线，在 `Inspector → Connections` 查看两端、信号和胶合单元样本。点击 `Focus glue logic` 以样本单元打开 `Focused`，按 `Alt+Left` 返回刚才的框图和选区。
- 双击子模块实例进入该实例。Compare 模式在 `Overview` 旁选择 `A`、`B` 或 `Both`，再点击按钮切换相应画布。

画布显示 `Partial` 时，可在 `Diagnostics` 或 `Log` 查看预算截断和未定义黑盒等原因。此时框图保留已确认的连接，逐条核对时可以使用 `Focused`。

**跟做：先看层次，再进入实例。** 打开 [`examples/module_hierarchy_demo.v`](../../examples/module_hierarchy_demo.v)，在 `hierarchy_demo_top` 点击 `Overview`，核对 `u_compute_left`、`u_compute_right`、`u_io` 与 `u_diagnostic` 四个实例框。双击 `u_compute_left` 进入其独立实例上下文，再按 `Alt+Left` 返回框图。该示例的 `cycle_probe` 分支故意递归，用于演示层次展开保护；它不代表整幅设计已完成跨层连接证明。

### Focused（多根节点双向局部聚焦视图）

以一个或多个选定对象（**Cell 或 Net，最多 32 个 roots**）为起点向前后扩展局部原理图：

- **`Fanin` / `Fanout` 深度**：取值 `0–99`；设为 `0` 即关闭该方向扩展（如 `Fanout = 0` 即纯扇入逻辑锥）。
- **`Focused output` 延续标记**：即使 `Fanout = 0`，如果可见线网仍连接视图外负载，系统会在边界显示延续标记，提示信号继续扇出。
- **多根合并与预算**。多个 roots 的邻域自动合并去重，达到 32 个上限时拒绝继续追加并提示。静态网表的 Focused 视图默认最多保留 512 个源图节点，另绘制边界标记。高扇出线网的端点超限时，优先保留显式选择的单元，在预算内为各网保留有实际接线的驱动与负载，再补充其余驱动和负载。`Diagnostics` 和 `Log` 会列出省略的端点数。如需查看特定负载，可将该单元加入 roots。

**反馈环与自反馈**：寄存器反馈、父层 module 实例之间的连接回路可以按同样方法浏览；Focused 遍历会去重，并受深度和节点预算约束。默认 AnchorLayered 在 Single/Compare 中保留可见的直接 `Q→D` 自环。例如加载下面的网表，选中 `r` 后点击 `Replace roots`，可查看其反馈连线：

```verilog
module feedback(input clk, output q);
  DFF r(.D(q), .CLK(clk), .Q(q));
endmodule
```

Focused 是局部视图；若回路中部分节点位于当前范围之外，可调大 Fanin/Fanout 深度或追加 roots。父层的实例间连接与子模块内部连接分别在对应层级查看，跨边界追踪使用 [Parent occurrence](#本层连接与跨父层连接current-module-vs-parent-occurrence)。

**管理 Focused roots**：

- Inspector 的 `Replace roots`：用当前选中的 Cell 或 Net **替换**全部已有根。
- Inspector 的 `Add to Focused`：保留已有根并**追加**当前选中对象。
- 画布上方 `Roots` 菜单：展示全部 root chips 并支持输入筛选；点击 chip 激活并居中对应根（不重新布局），点击 chip 右侧 `×` 或 `Remove selected` 移除单个根，`Clear roots` 清空全部根（大模块回 `Search-first`，中小模块回 `Whole`）。增删激活期间保持 `Fanin` / `Fanout` 深度不变。

### 大图 Search-first 工作流（> 500 单元）

打开超过 500 个单元的大型模块时，默认进入 `Search-first`：后台已完成解析、图提取与搜索索引构建，暂不执行全图几何布局与海量 DOM 渲染。

静态网表在三种视图下都要先提取完整连接。若一张图内所有多驱动线网需要展开的边合计超过 262,144 条，系统会保留原画布。此时可在 `Log` 中查看需求总数及影响最大的线网，核对引脚方向、减少共享同一线网的双向端口，或单独打开较小的模块。普通单驱动线网的扇出不计入这个上限。

**推荐五步法**：

1. 在顶部搜索框输入目标实例、线网、端口或单元类型。
2. 点击或按 `Enter` 激活结果，瞬间生成围绕该对象的 `Focused` 局部图。
3. 在画布上方调节 `Fanin` / `Fanout` 增减上下文层数。
4. 在 `Inspector → Connections` 点击上下游驱动、负载或跨层连接逐步追踪。
5. 需要审视宏观轮廓时，按模块结构选择 `Open Hierarchy Overview` 或 `Whole`。

---

## 3.6 分析当前子图的重收敛路径

打开 **`Navigator → Analysis`**，即可分析当前可见逻辑（Whole 或 Focused 范围）中的组合重收敛结构：

- **结果列表**　顶部显示模块、范围、可见节点数与结果数。每行对应一个分叉点和一个汇合门，同一信号从分叉点出发，沿两条内部单元互不重合的路径到达汇合门。多输出单元还会显示输出引脚名。可按分叉点或汇合点的名称、ID 筛选，也可用 `Go to` 跳到指定行。
- **详情与着色**：点击一行打开 `Inspector → Analysis`，列出两条见证路径、各自的门级数与连接数：
  - 路径 1 为**蓝色**，路径 2 为**橙色**，共用端点或线段为**紫色**。
  - `Connections between endpoints` 显示并集状态、可展示的连接数和两条见证之外的额外连接数。部分结果只报告已发现的连接。点 `Show all connections` 按原顺序连续查看连接。两条路径和并集较长时，可分别在对应分区筛选连线。`not routed` 的隐藏线网仍参与逻辑分析。
  - `Locate`、`Zoom to selection` 和 `F` 定位两条见证路径。点 `Back to …` 返回对象并保留高亮，点 `Clear` 清除该侧分析高亮。选中画布路径成员后，可从 `Related reconvergence` 跳到对应结果。当前项被筛选隐藏或滚出视野后，点 `Show current result` 找回。
- **范围与边界语义**：
  - `Focused` 裁掉一条支路后，对应结果自动移除；平移、缩放和移动单元保留已完成分析。
  - Compare 中用 `Side A` / `Side B` 浏览两侧结果。选择结果后检查右栏的侧别、模块和范围。返回时仍可查看原侧的对象。
  - 寄存器、黑盒与未展开子模块在输入处终止组合路径，其输出可作为新路径起点。
- **部分结果与控制**：`Partial results` 表示因组合环、多驱动、引脚方向歧义或分析预算耗尽而保留了已证明结果。可用 `Cancel` 取消正在运行的分析、`Run again` 重算、`Retry detail` 单独重试详情，并在底部 `Log` 中查看模块、侧别、范围与错误详情。

---

> 下一章：[4. 布局引擎、显示选项、不布线 Net、Adjust 与导出恢复](04-layout-routing-and-adjust.md)
