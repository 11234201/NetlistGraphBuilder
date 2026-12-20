# 5. Timing 时序标注与 Compare 双模块对比

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[4. 布局引擎、显示选项、不布线 Net、Adjust 与导出恢复](04-layout-routing-and-adjust.md)

本章详细介绍 NGB Timing Format v1.0 时序报告导入、全局显示策略、层级隔离与漏配诊断，以及 Compare 双模块并排对比的全部功能。

---

## 5.1 Timing 时序格式（NGB Timing Format v1.0）

完整格式规范见 [`docs/design/timing_format_spec.md`](../design/timing_format_spec.md)。系统支持 **列式文本（空格 / Tab / CSV）** 与 **结构化 JSON** 双模输入，覆盖 `pre_map`、`post_map`、`post_layout` 全阶段，支持多文件追加合并（`File → Netlist + Timing → Add timing file(s)…`）。

### 标准列式文本格式（Tabular / CSV）

默认**简单模式**仅需 4 列（`point at rt slack`），支持 `@module`、`@stage`、`@unit`、`@scenario` 指令头、`#` / `//` 注释及 `-` / `NA` / `null` 缺省占位；省略 `slack` 且给出 `at` 与 `rt` 时自动按 `slack = rt - at` 推导：

```text
@module top
@stage post_map
@unit ns

point        at      rt      slack
in_a[0]      0.120   0.100   -0.020
out_sum[0]   0.850   0.800   -0.050
u0/A1        0.728   0.717   -0.011
u0/ZN        0.825   0.814   -0.011
```

**详细模式**：在表头按需追加 `delay`（或 `incr`）、`slew`（或 `trans`）、`edge`（`r`/`f`）、`kind`（`port`/`pin`/`net`）：

```text
@module top
@stage post_layout
@unit ns
point        at      rt      slack    delay   slew    edge   kind
u0/A1        0.728   0.717   -0.011   0.098   0.065   f      pin
u0/ZN        0.825   0.814   -0.011   0.097   0.042   r      pin
```

**核对报告中的对象类型**

有些工具把边界端口写成 `pin`，或把子模块引脚写成 `port`。工作台先按声明类型查找，找不到候选时可兼容另一类。打开底部 Log，筛选 Timing，展开 `timing.match` 的详情。`kindFallbacks` 显示两种回退的数量，样本中的 `kind` 是报告声明，`actualKind` 是实际匹配类型。若实例名本身含冒号，例如 `u:Leaf`，请在报告路径里完整保留它。

本地子模块接口声明完整时，未声明的引脚和明确超出固定总线范围的位号不参与最差裕量和徽标计算。查看 `timing.partial-match` 中的 `undeclared-module-pin` 样本可定位这些报告行。已声明但未连接的引脚仍能匹配。参数化范围无法确定时按声明名匹配，接口不完整时保留按实例归类的兼容行为。无作用域的报告与显式指定 `@module __default__` 的报告分开处理。

> **Net 时序归属约定**：当 `point` 指向内部线网（`net`）时，其 `at`、`rt`、`slack` 表示该线网 **Source（驱动源根端）** 的时序，并会自动沿 `assign` 别名链回溯挂载至驱动端口或驱动单元输出引脚；选中导线时可直接查看其 Source 时序。

### 结构化 JSON 格式

适合 EDA 工具程序化导出，支持紧凑数组 `[at, rt, slack]`、详细对象及多模块 `"modules"` 字典：

```json
{
  "version": "1.0",
  "module": "top",
  "stage": "post_layout",
  "unit": "ns",
  "points": {
    "in_a[0]": [0.120, 0.100, -0.020],
    "u0/A1": { "at": 0.728, "rt": 0.717, "slack": -0.011, "delay": 0.098, "slew": 0.065, "edge": "f" }
  }
}
```

---

## 5.2 全局时序显示策略

`Settings → Timing` 提供全局 `Metric` 指标过滤与 `Threshold` 违例阈值（对 Single、Focused、Compare 两侧及 SVG 导出同步生效）：

- **`Metric`**：
  - `Worst Slack`（默认）：展示输出引脚最差 Slack 与输入引脚到达时间（AT）。
  - `AT` / `RT` / `Delay` / `Slew`：整图仅展示单一物理维度，避免文字拥挤。
  - `All` 展示 AT、RT、Slack 三个基础指标，也允许手选 Delay 或 Slew。
  - `None` 隐藏画布与 SVG 导出的所有徽标。再次切换时，先前勾选的指标按当前模式显示，位置偏好保留。引脚悬停、`Inspector → Timing` 与违例着色仍可用。刷新页面后仍沿用 `None`。
- **`Threshold (ns)`（Slack 违例阈值，默认 `0.0`）**
  - 仅当 `slack < threshold`（严格小于）时判定为关键路径违例并渲染醒目红色（`timing-critical` / `pin-critical`）。
  - 设为正数（如 `0.05`）可提前筛选余量紧张的边缘路径；设为负数（如 `-0.10`）可仅突出严重超标违例。
  - Single 和 Compare A/B 共用 ns 阈值。输入 `0.05` 时，`0.020 ns` 与 `20 ps` 都会标为违例，`50 ps` 不会。表头、悬停内容与徽标显示各自数据集的单位。
  - 旧 Session 的非零阈值若缺少可靠的单位，设置面板会保留原值并提示确认。确认前使用 0 ns。在 `Threshold (ns)` 输入换算后的数值即可确认。新保存的阈值明确记录 ns。
  - 违例徽标在数值前加 `!`。空间有限时优先显示所选指标中的最差 Slack。完整所选数据可在 Inspector 与导出 SVG 的徽标说明中查看。

---

## 5.3 层级隔离、图元排版与漏配诊断

- **端口与 `hinst` 图元排版**：端口图元采用上下双行垂直居中排版（上行名称、下行徽标），避免窄框文字溢出；父模块视图中的子模块实例（`hinst`）支持展示 `kind: "port"` 引脚时序徽标及整线总线引脚的最差位（worst-bit）高亮。
- **跨层级作用域隔离与转义名兼容**：
  - 支持多个源文件、任意顶层模块及显式 `occurrencePath` 下的严格层级时序隔离（多实例化子模块未指定具体 occurrence 时拒绝混合拼合不同实例引脚）。
  - 模块名精确匹配优先，并保持大小写和源文件归属。报告名称可用 `_`、`-`、`.`、`:` 包装完整的已知模块名；只有唯一候选且实际对象存在时才匹配。同名源文件、`Top` 与 `Top_copy` 等多候选不能靠去包装消歧，应改用精确模块名或实际实例路径。
  - 允许顶层完整路径、中间模块相对路径与本模块短路径为同一实例的不同引脚补充时序；支持 `a_q\[33\]` 方括号转义、整端口与显式切片、`\/` 转义斜杠及含 `:` 的转义实例名。多比特范围的覆盖与歧义边界见下文。
- **`Inspector → Timing` 详情与徽标定制**：
  - 选中已匹配单元后，列出所有引脚的 `AT`、`RT`、`Slack`、最差引脚（`worst pin`）、最差裕量与违例状态；支持逐引脚/指标勾选画布 badge、调整挂载方位（左上/右上/左下/右下），点击 `Default badges` 一键恢复。
  - **缺时序漏配诊断**：若某颗单元未能匹配到时序，面板会展示与该实例相关的候选路径、因作用域或顶层歧义被过滤的记录及解析告警；点击 `Log cell timing details` 可将详情写入底部 `Process Log`（`Timing` 阶段）并导出 JSONL。名称候选歧义或预算超限分别显示 `timing.ambiguous-module-name`、`timing.module-name-budget` 告警，其他确定记录继续使用。

### 多比特端口、区间时序与逐位核对

`point` 可使用真实整端口名、位选或切片，如 `a`、`a[0]`、`a[3:1]`；用 `kind: port` 或文本的 `kind` 列明确指定端口。`kind: net` 的整线与切片记录仍表示其驱动源时序，并沿已确定的别名连接查找实际驱动。升序范围、非零下标、转义标量与向量位按源声明区分，不能只按画布标签猜测身份。

可以用下面的小例子核对显示范围。先通过 `File → Netlist + Timing → Paste netlist…` 载入：

```verilog
module timing_bus_demo(input [3:0] a, output [3:0] y);
  assign y = a;
endmodule
```

再通过同一分组的 `Paste timing…` 导入：

```text
@module timing_bus_demo
@unit ns
point       slack   kind
a           -0.2    port
y[2:1]      -0.7    port
```

在默认 `Buses` 下，查看输入与输出端口的时序标记；再到 `Settings → Display → Connections` 切成 `Bits`，应看到 `a[3:0]` 的四个输入端口都带报告值，输出只有 `y[2]` 和 `y[1]` 带报告值。`y[3]` 与 `y[0]` 不会因显示为同一总线而获得时序。切回 `Buses` 后，端口标记是已有报告的汇总，不能据此认定每一位都有覆盖。

核对区间时还需注意：

- 多条逐位报告合并到一个总线端口时，按最差 Slack 选择完整记录；AT、RT 等值来自同一条记录，不能把总线徽标理解成各指标分别取极值。
- 端口切片必须完整落在声明范围内。例如上例的 `a[4:3]` 越界，该条记录不接受，合法记录继续使用；`Log` 中的未匹配样本保留报告点名和行号。
- 超宽紧凑总线的一小段不一定能证明整个物理引脚的时序。`partial-signal-range` 表示范围映射不完整，系统不会把片段的数值外推成整引脚时序；`multiple-net-drivers` 表示报告区间存在驱动冲突，不会随意选一个驱动挂载。
- 显示切换不运行 STA，也不会为没有匹配报告的表达式算子补算延时或 Slack。发生范围或层次歧义时，打开底部 `Log`，筛选 `Timing`，展开 `timing.partial-match` 等记录，再复制或导出 JSONL 核对模块、Single/Compare 侧、未匹配样本与原因。

---

## 5.4 Compare 双模块对比

### 进入、独立侧文件与退出

1. 加载包含至少两个 `module` 的网表。如果第一份文件只有一个模块，使用 `File → Add design file(s)…` 追加另一份文件。
2. 点击顶部 `Compare`。多文件设计若有多个可选版本且无唯一推荐，先在 **Choose module B** 中按文件名选择 B。取消后仍停留在原画布。
3. 在画布上方的 Compare 配置行中分别指定 `A` 与 `B` 模块，点击 `Apply` 应用草稿组合。
   - 系统先推荐 `originalName` 精确相同且唯一的模块；否则，在 `_`、`.`、`-` 分隔边界上查找完整模块名被前后缀包装的唯一配对。匹配保持大小写和源文件身份，不固定识别某几个版本后缀；有多个候选时留给用户选择，不按数组顺序自动配对。
   - **`A files` / `B files`**：支持分别为 A 侧或 B 侧独立加载/粘贴 Verilog 网表与**侧别专属 Timing**（点击 `Clear A/B timing override` 可清除单侧时序覆盖并回退至全局共享时序）。
   - 内置示例中通过 `A files` 或 `B files` 加载或粘贴网表时，另一侧保留示例模块，侧标题标明来源。成功后自动清除演示时序，用户已加载的时序保留。通过 `File` 直接打开或追加网表会替换初始示例。
4. 点击顶部 `Single` 或 `Sync & cone → Return to Single` 返回单图模式（保持各自视口，不强制 Fit）。

A/B 身份始终稳定：A 位于左侧（或上方），B 位于右侧（或下方）；`Inspector` 顶部明确标注 `A · Compare · <module>` 或 `B · Compare · <module>`。

顶部模块名旁的模式说明对应已应用的画布。模式相同时会合并成 `A/B · Whole` 之类的简写，小窗口中显示 `A/B modes`。将鼠标停在虚线下划线处，或按 Tab 聚焦该处，就能分别查看 A、B 的模式和 Show Path 状态。出现 `Not applied` 时，下拉框中的草稿尚未生效。

### 总线显示与 Single/Compare 的设置范围

- **`Settings → Display → Connections`**：在 Compare 中选择 `Buses` 或 `Bits`，会同时更新 A/B 两侧；此设置与 Single 独立保存。例如先在 Single 使用 `Buses`，进入 Compare 改成 `Bits`，返回 Single 仍为 `Buses`，再次进入 Compare 则继续使用 `Bits`。
- **`Gate symbols`**：Single 与 Compare 共享。涉及普通 MUX 选择端换边时，按当前引擎同步更新实际测量与导线，两侧准备完成后一起显示；失败时保留旧画布和原设置。
- **`Renderer`**：当前页面共用 `Auto` / `SVG` / `Canvas 2D` 选择；Auto 按每侧的视图与规模分别决定后端，因此 A/B 可以使用不同后端。两侧仍各自保留选区和相机，切换后端不改模块配对或布局引擎，详见 [4.3](04-layout-routing-and-adjust.md#43-显示选项与大图渲染策略)。
- **历史与刷新**：顶部 `←` / `→` 或 `Ctrl+Z` / `Ctrl+Y` 可撤销和恢复连接/符号切换；刷新通常先恢复 Single，再进入 Compare 时恢复保存的 Compare 连接模式。显示模式改变不合并两侧各自的时序数据，范围匹配仍受上述源身份与作用域规则约束。
- 在普通本地 Compare 中刷新后，用 `File → Resume Compare` 重新打开已生效的 A/B 模块或实例。重新加载需要的 Timing 报告和 Liberty 库，再检查两侧数值。此操作仅恢复配对，忽略未应用的选择。若在内置示例上使用了自己的 Timing 报告，刷新后示例时序保持关闭。
- **Golden**：只保存 Single 工作区，包含其连接与符号模式；在 Compare 中 `Load Golden…` 会退出对比后恢复对应 Single。若要保存某一对比侧当前的显示结果，使用该侧 `Path information → Export SVG`。步骤与旧版坐标迁移见 [第 4 章](04-layout-routing-and-adjust.md#46-导出-svglayout-golden-与状态恢复)。

### 分屏方向与视口/点击同步

- **`Split`**：默认 `Left / Right`（左右分屏），可切换为 `Top / Bottom`（上下分屏），切换后自动适配两侧视口。
  - 标题栏的百分比表示各画布的当前缩放倍率。宽度允许时，`Split` 旁的提示估算换方向后较小一侧的 Fit 倍率能提高多少。若文字仍小，可放大或进入 `Focused` 检查局部。
  - 在一侧空白处按下鼠标可切换活动侧。Inspector 中的 A/B 标识始终指向已选对象的来源。`Overview` 旁可单独指定 A、B 或 Both。
- **`Sync & cone → Sync pan / zoom`**（默认开启）：平移时两侧移动相同屏幕像素，缩放时使用相同倍率比例，指针按各容器中的相对位置对应；工具栏缩放用各侧中心。任一侧到缩放边界时两侧共同停止该方向，`Fit view` 分别适配各侧内容。两侧保留自己的阅读位置；取消勾选后独立操作。
- **`Sync & cone → Center match on click`**（默认开启）：在一侧单击端口、cell 或 net 时，另一侧自动将当前图中的同名对象居中；关闭后仅高亮对侧同名对象而不移动对侧视口。
- **`Fit view`**：同时将 A/B 两侧画布适配至各自可视窗口。

### Compare 搜索与层次导航

顶部 Search 在 Compare 中仅检索已经 `Apply` 的 A/B 模块，结果标明所属侧。选择结果会在对应侧定位；目标未绘制时，在该侧扩展或建立 Focused。修改 A/B 下拉框但尚未 Apply 时，搜索仍属于原配对；应用新配对后应重新搜索，避免按旧结果理解当前画布。

`Overview` 旁可选择 `A`、`B` 或 `Both`，只切换指定侧的层次框图。双击子模块引脚进入、双击端口返回父层也只作用于操作侧，另一侧保留原模块与阅读位置；父实例不唯一时需显式选择实例。步骤见 [3.1](03-netlist-navigation-and-views.md#31-模块选择与层次树导航)。

**跟做：核对同名端口与两侧阅读位置。** 打开 [`examples/two_equivalent_style_modules.v`](../../examples/two_equivalent_style_modules.v)，将 A 设为 `compare_demo`、B 设为 `compare_demo_Flex` 并 Apply。搜索 `y`，分别激活 A/B 端口结果，核对 Inspector 的来源。开启 `Sync pan / zoom` 后拖动和缩放一侧，再切换 SVG / Canvas，检查两侧各自的阅读位置；用 `Fit view` 才分别重新适配内容。该练习只核对交互与结构提示，不构成等价证明。

### 跨侧联动与启发式结构差异高亮

在 **Help → Compare legend** 中可以查看图例。普通 Compare 的结构标记和选中联动使用不同的判断条件。

- **蓝灰实线**表示两侧共有的门类型或同名线网。端口还要核对方向和位范围。
- **棕橙虚线**提示仅一侧具有该门类型、缺少同名线网，或端口未匹配。端口、黑盒和 Focused 边界还会使用自身的颜色或线型。
- **紫色轮廓或连线**标出选中对象及对侧找到的对应对象。点击门时按实例名联动。请在 Inspector 核对实际选中侧。
- **红色与时序徽标中的 `!`** 提示 Slack 低于当前阈值。普通时序标注可将轮廓改为蓝色。时序、映射和分析叠加可能覆盖基础颜色。

可用内置示例核对。A 的 `u_parity` 和 B 的 `u_mix` 都是 XOR 门，结构统计将 XOR 计为共有类型。两者实例名不同，单击 `u_parity` 不会选中 `u_mix`。类型共有无法证明实例一一对应，功能等价性需要单独验证。

### Compare 下的 Focused roots 与 Output cone

- **独立根与 `Sync Focus roots`（默认开启）**：
  - 开启时，`Add to Focused` / `Replace roots` 若在对侧找到同名匹配单元则自动同步；`Remove selected` 同步移除对侧对应根；`Clear roots` 清空两侧全部根。
  - 关闭后两侧根操作完全独立，但 `Fanin` / `Fanout` 深度始终为两侧共享设置。
  - `Roots` 菜单中的 chips 带 `A:` / `B:` 前缀。上下文栏 `Focused` 以活动侧为起点；`Whole` 清除两侧 roots 与 Output cone 并返回两侧整图；`Layout → Reset view overrides` 同时清除两侧覆盖。
- **同名输出逻辑锥（`Sync & cone → Output cone`）**：
  - 列出 A/B 两侧共有的输出端口，选择后两侧同步提取该输出端口的扇入逻辑锥，并用 `Output depth` 控制层数；选 `Whole module` 返回整图对比。
  - `Output cone` 与 `Focused roots` 互斥切换，避免局部裁剪冲突。
- **对比统计与单侧导出**：
  - `Navigator → Design` 并列展示两侧单元总数、门类型分布、估算逻辑深度、最大扇出、数量差值、未匹配统计及两侧模块注释属性。
  - `Depth A/B` 按各侧完整模块图的最长结构路径统计单元数。寄存器、黑盒和子模块实例各计一级，端口和赋值不增加级数。图中有结构闭环时，该侧显示 `Cycle`，`Depth delta` 显示 `—`。寄存器反馈也属于结构闭环，单凭此标记无法判定存在组合逻辑环。
  - Compare 中打开 `File`，在 `Export SVG (Single only)` 下方选择所需侧。例如 B 侧已有报告时，点击 `Open B path report`。若显示 `Show Path for B…`，先选择端点并点击 `Apply`。在 `Path information` 报告内点击 `Export SVG`，导出该侧已应用查询的视图。A 侧操作相同。未应用的草稿不参与导出，`Save Golden` 仍仅用于 Single。

---

> 下一章：[6. Show Path 路径追踪与逻辑级数](06-show-path.md)
