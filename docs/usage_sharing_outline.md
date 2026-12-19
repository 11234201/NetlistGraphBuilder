# Netlist Graph Builder 使用分享提纲

> **面向听众**：第一次使用本项目、具备基本数字电路知识的同学/同事  
> **建议时长**：35–40 分钟（现场操作为主，围绕同一组小示例逐步展开；完整参数与格式见 [使用教程](USER_GUIDE.md)）  
> **分享主线**：先打开并看懂结构 → 再带着时序和路径问题分析 → 迁移到双模块对比 → 最后平滑过渡到 AIG 工作区

```mermaid
flowchart TD
    A[1. 项目定位与解决的问题] --> B[2. 启动项目]
    B --> C[3. 导入网表，得到第一张图]
    C --> D[4. 认识画布、左右栏与连接追踪]
    D --> E[5. Timing：在结构上叠加时序]
    E --> F[6. 常用 Settings：改善阅读与识别]
    F --> G[7. Focused：围绕目标缩小范围]
    G --> H[8. Show Path：追踪路径与级数]
    H --> I[9. Compare：双模块结构对比]
    I --> J[10. AIG：复用操作 + 特有结构分析]
    J --> K[11. 保存导出与上手练习]
```

---

## 1. 项目是什么，适合解决什么问题

### 一句话介绍

**Netlist Graph Builder** 是一个**离线可用**的门级结构化 Verilog 原理图浏览器与分析工作台，同时内置独立的 **AIG（And-Inverter Graph）分析工作区**。

### 适合解决什么问题

- **快速看懂综合后的门级网表**：在没有大型商业 EDA GUI、或纯离线/内网环境下，把结构化 Verilog 变成可交互、可搜索的正交原理图。
- **带着问题追踪电路**：结合导入的时序报告定位负 Slack 单元，围绕关注对象抽取局部逻辑锥，或直接查询指定起止点之间的连接路径与逻辑级数。
- **对比两版设计的结构变化**：并排对比优化前后的两个模块，同步联动查看同名输出锥与结构差异。
- **离线分析 AIG 结构**：直接浏览 ABC 导出的 AIG（DOT / 平坦两输入组合 BLIF），查看逻辑层级、重汇聚路径以及 XOR / XNOR / MUX 逻辑块。

### 三个核心特点

1. **完全离线，零依赖上手**：浏览器端直接运行，布局引擎（AnchorLayered / ELK / Graphviz WASM）全部本地内置，无需联网或安装 npm 依赖。
2. **没有 `.lib` 也能看**：内置 2,900+ 常见标准单元推断规则，无 Liberty 库即可自动识别门类型与引脚方向；有 `.lib` 时可按需导入进一步提升准确度。
3. **面向大图的渐进阅读**：大图默认走 `Search-first`（先搜后画）+ `Focused`（局部聚焦），配合渐进渲染和 LOD 细节隐藏，避免一上来被整张大图卡住。

### 技术实现简览

| 组成部分 | 使用技术 |
| --- | --- |
| 核心界面、解析与分析 | 原生 JavaScript（ES Modules）、HTML/CSS、交互式 SVG |
| 本地启动服务 | Node.js 18+ / Python 3.6+（源码直接启动） |
| 离线发布与集成 | Windows 离线包（`.exe`）、Linux 单文件启动器（C++17）、EDA Tcl 接口（`ngb.tcl`） |

### 使用前对齐两点边界

- **输入对象**：网表侧面向**综合后的结构化 Verilog**（非行为级 RTL 综合）；AIG 侧支持 **ABC AIG DOT** 和**平坦两输入组合 BLIF**（不含二进制 `.aig` / `.aag`）。
- **分析定位**：Timing / Level 数值来自外部报告导入；Compare 提供的是**启发式结构差异提示**，不等同于形式化逻辑等价验证（LEC）。

> **演示动作**：此时在屏幕上展示一张已经打开的小网表（`compare_demo`），让听众先对最终效果有直观印象。  
> **口播衔接**：“了解定位之后，我们先走一遍最短路径——把服务启动起来，打开第一份网表。”

---

## 2. 启动项目

### 分享具体内容

1. **主推一种现场启动方式**（根据听众主要环境二选一，其余一笔带过，避免卡在环境配置）：
   - **Windows 离线包**：完整解压发布包（保留 `app/`、`runtime/` 与 `.exe` 同级），直接双击 `NetlistGraphBuilder.exe`；程序自动在 `127.0.0.1` 起服务并弹出浏览器，使用期间保持控制台窗口打开，关窗口或 `Ctrl+C` 即退出。
   - **源码目录统一入口**：Windows 运行 `.\ngb.cmd`，Linux/macOS 运行 `./ngb`，无需 `npm install`，脚本会自动探测可用的 Node.js 18+ 或 Python 3.6+。
2. **补充端口与服务器场景**：
   - 默认监听 `127.0.0.1:4173`，端口被占用时会自动顺延空闲端口；仅监听本地回环地址，不对外暴露端口。
   - 若听众日常在 Linux 服务器上跑综合，补一句：可通过 SSH 端口转发在本地浏览器访问，配合 `File → Open from server…` 直接浏览并加载服务器文件，还支持在终端交互式输入命令（详细用法留到问答）。

> **口播衔接**：“浏览器页面已经起来了，下面把设计文件送进来，画出第一张图。”

---

## 3. 输入网表，得到第一张图

### 分享具体内容

1. **导入入口**：
   - 主入口：`File → Open design…` 选择 `.v` 文件；如果文件里包含多个 `module`，在左侧选择要查看的目标模块。
   - 顺带提一句其他快捷入口：支持**直接拖放文件到页面**、在空白处 **`Ctrl+V` 全局粘贴**、通过 `File → Netlist + Timing → Add design file(s)…` 追加合并多份网表（同名模块会自动用 `[filename]` 消歧），以及 `Paste netlist…` 临时粘贴代码片段。
2. **图元与网表元素的对应关系**：
   - 左右边缘的端口（`input` / `output`），包括转义名称（如 `\probe[1]`）的正常显示。
   - 中间的标准单元实例（显示实例名 + 单元类型，如 `u_join` / `NAND3_X1`）、引脚方向（左入右出）与正交线网（net，如 `joined`）。
   - 强调此时**没有加载 `.lib`**，软件已自动推断出 `NAND3_X1` 和 `XOR2_X1` 的门类型与引脚方向（Liberty 导入放到第 6 节讲）。

### 现场演示步骤

1. 打开 [two_equivalent_style_modules.v](../examples/two_equivalent_style_modules.v)。
2. 选择模块 `compare_demo`（说明同文件里的 `compare_demo_Flex` 留到第 9 节 Compare 使用）。
3. 指认输入端口 `a`、`b`、`c`、`\probe[1]`，输出端口 `y`，以及两个单元 `u_join`、`u_parity` 和中间线网 `joined`。

> **口播衔接**：“图已经画出来了，接下来看看工作台各个区域分别干什么，怎么快速找对象、追连接。”

---

## 4. 认识画布与左右信息栏，再完成一次连接追踪

### 分享具体内容

| 区域 | 核心作用 | 本节具体讲什么 |
| --- | --- | --- |
| **左侧 Navigator** | 选范围、看统计、进分析 | `Hierarchy`：切换模块与浏览子模块层次树；`Design`：查看当前模块单元总数、门类型分布、估算逻辑深度与最大扇出；预告 `Analysis`（重收敛）和 `Path`（路径级数） |
| **中央画布** | 看结构、选对象 | 滚轮缩放、拖拽平移、`Fit view` 一键适配；单击选中单元/端口/线网高亮其关联连接（拖拽平移不会取消高亮，点空白处取消）；顺带提顶部 `←` / `→`（`Ctrl+Z` / `Ctrl+Y`）支持视图历史回退 |
| **右侧 Inspector** | 看选中对象的详情 | `Connections`：查看驱动（driver）、负载（load）及跨层次父层连接，点击条目可直接跳转并居中；`Attributes`：查看单元推断来源与 Verilog 注释属性；查看 `Timing`；`Adjust` 仅在 Debug 激活后显示 |
| **顶部搜索与布局控制** | 找对象、腾空间 | 顶部搜索框（快捷键 `/`）支持按 module / port / net / instance / cell type 搜索；选中后按 `F` 居中放大；点击面板 `Hide` 或顶栏 `Navigator` / `Inspector` 开关可隐藏左右栏，让画布占满宽度（不触发重排） |

### 现场演示步骤

1. 在顶部搜索框输入 `u_join` 并选中，按 `F` 居中聚焦。
2. 在右侧 `Inspector → Connections` 查看 `u_join` 的输入（`a, b, c`）与输出线网 `joined`。
3. 点击 `joined` 跳转到该线网，再沿负载跳到 `u_parity`，演示“无需肉眼找线，直接顺着面板追踪”。
4. 演练一次点击左右栏 `Hide` 与顶部按钮恢复，展示大屏看图体验。
5. （可选补充）若听众关心多层次设计，简要说明在层次网表（如 [module_hierarchy_demo.v](../examples/module_hierarchy_demo.v)）中可双击子模块实例钻取进入，并在 `Connections` 中同时看到 `Current module` 与 `Parent occurrence`。

> **口播衔接**：“现在我们已经能顺着结构查清楚谁连着谁了，下一步给这张结构图叠加上时序数值。”

---

## 5. Timing：在结构上查看时序信息

### 分享具体内容

1. **核心概念与格式说明**：
   - 快速统一三个指标含义：`AT`（到达时间）、`RT`（要求时间）、`Slack = RT - AT`（负值表示违例）。
   - 说明项目支持标准列式文本（空格/Tab/CSV）与 JSON 两种格式，最小只需 `point at rt slack` 四列，也可以带 `delay`、`slew`、`edge` 以及 `@module` / `@unit` 头；网表驱动源会自动沿 `assign` 别名链回溯。
2. **查看单对象与全局时序**：
   - 导入后，先选中单元在 `Inspector → Timing` 查看每个引脚的 `AT / RT / Slack / Delay / Slew` 明细。
   - 再打开 `Settings → Timing`，演示切换全局展示指标（`Worst Slack`、`AT`、`RT`、`Delay`、`Slew`、`All`、`None`）和调节 `Threshold`（默认 `0.0`），观察画布上违例单元的高亮变化。
3. **排错意识（非常重要）**：
   - 强调报告中的 `@module` 名和对象路径必须与网表一致；如果发现某个单元没有标出时序，不要盲猜，直接选中该 cell 看 `Inspector → Timing` 里的**未匹配原因诊断与报告行号定位**。

### 现场演示步骤

1. 通过 `File → Netlist + Timing → Open timing…`（或直接拖放）加载 [compare_demo_timing.txt](../examples/compare_demo_timing.txt)（说明其中数值是人工教学数据，非实测 STA）。
2. 选中 `u_join`，在 `Inspector → Timing` 展示输入引脚正 Slack（`+0.10`）而输出引脚 `u_join/ZN` 变为负 Slack（`at=0.25, rt=0.21, slack=-0.04`）。
3. 打开 `Settings → Timing`，将指标从 `Worst Slack` 切到 `AT` 再切回，并把 `Threshold` 从 `0.0` 调到 `-0.05` 与 `0.0` 对比高亮变化。

> **口播衔接**：“时序已经叠加到电路图上了。在进入局部聚焦之前，我们先认识几个最常用的 Settings，把图调到最顺眼、最易读的状态。”

---

## 6. 其他 Settings：按使用目的分组介绍

### 分享具体内容

按“想解决什么阅读问题”分四组介绍，不逐项念参数手册：

1. **调整显示（`Settings → Display`）**：
   - `Gate symbols`：在 `Rectangles`（统一矩形框，信息规整）和 `Conventional`（标准逻辑门符号，含反相气泡）之间即时切换，不改变布线几何。
   - `Show aliases`：控制是否把 `assign` 别名连线显式画出来（预告在 `compare_demo_Flex` 的 `assign y = result` 上最直观）。
2. **调整布局与间距（`Settings → Layout`）**：
   - 说明默认引擎是 `AnchorLayered`（失败时自动按 `AnchorLayered → ELK → Simple` 降级，全部离线）。
   - 演示 `Cell spacing` 可滑动或直接输数字微调疏密；强调高扇出（≥8）会自动插入 `Fanout hubs` 减少平行长线。
3. **改善单元识别（`Settings → Liberty` & `Cell Config`）**：
   - `Liberty`：有工艺库时可在此加载 `.lib`，利用库里的引脚方向与布尔 `function` 提高识别准确度；无库也不影响浏览。
   - `Cell Config`：遇到私有/冷门单元显示为黑盒时，可手工补充门类型与引脚方向，并支持 JSON 导出分享给团队。
4. **两条实用的读图小技巧**：
   - **指定 Net 不布线**：选中 `clk`、`reset` 等满屏飞线，在 `Inspector → Connections → Net routing` 取消勾选 `Route net`；强调**只隐藏几何走线，不破坏连接关系与逻辑锥追踪**。
   - **Debug `Adjust` 调试**：以 `?debug=1` 打开页面后可进入 `Debug: Adjust` 拖拽节点微调位置，松手后仅局部重布关联导线；用 `Layout → Reset view overrides` 一键还原。

### 现场演示步骤

1. 在 `compare_demo` 上演示 `Gate symbols` 从矩形框切换到标准门符号，再调大一次 `Cell spacing` 看变化。
2. 点开 `Settings → Liberty` 与 `Cell Config` 展示入口位置即可（无需现场配置复杂 `.lib`）。
3. 选中 `joined`，演示取消勾选 `Route net` 后连线隐藏但 Inspector 仍保留连接，再勾选恢复。

> **口播衔接**：“这些设置能把小图调得很舒服；但实际工程里一个模块动辄几千上万个单元，全画出来根本没法看——这时就要靠 Focused 缩小观察范围。”

---

## 7. Focused：围绕关注对象逐步展开

### 分享具体内容

1. **`Whole` vs `Focused` 的区别**：
   - `Whole` 显示完整模块；`Focused` 以一个或多个 cell / net 为根节点（`Roots`，最多 32 个），按设定的前向/后向跳数只画局部邻域。
2. **核心操作与深度控制**：
   - `Replace roots`（替换全部根，重新以当前对象为中心展开）vs `Add to Focused`（保留已有根，追加新关注对象，把多块逻辑拼在一起看）。
   - 画布上方工具栏调节 `Fanin`（上游深度）与 `Fanout`（下游深度），`0` 表示不向该方向展开；通过 `Roots` 菜单查看或移除单个根。
3. **大图的正确打开方式——`Search-first`**：
   - 打开大模块时，工具不会盲目把全图一次性铺开，而是进入 `Search-first`：先在顶部搜出关心的实例或线网，选中后直接以它为根生成局部图；在搜索框点击当前画布外的新对象时会自动追加为新 root。
   - 只有在确实需要看全局轮廓时，再点上下文栏的 `Whole`（同时提及大图的渐进渲染和缩放低于 `0.65` 时的 LOD 细节隐藏）。

### 现场演示步骤

1. 在 `compare_demo` 中选中 `u_join`，点击 `Replace roots` 进入 Focused，将 `Fanin` / `Fanout` 分别设为 `1 / 0`、`0 / 1` 观察上下游裁剪。
2. 再通过 `Add to Focused` 追加 `u_parity`，展示多根合并查看，最后点 `Whole` 回到整图。
3. 打开 [large_buffer_chain_1024.v](../examples/large_buffer_chain_1024.v)，展示大图 `Search-first` 流程：搜索 `u_buf_512` → 自动居中生成局部邻域 → 调整 `Fanin / Fanout` 深度流畅浏览。

> **口播衔接**：“Focused 回答的是‘这个点周围连着什么’；如果我们的问题更具体——‘从 A 到 B 之间经过了哪些单元、有几级逻辑’——就要用 Show Path。”

---

## 8. Show Path：指定问题，查看路径与级数

### 分享具体内容

1. **三类典型查询模式**：
   - **双端点查询**：同时指定 `Starts` 和 `Ends`，抽取所有连通路径的并集。
   - **只指定终点（`Auto starts`）**：想知道某个输出或寄存器 D 端受哪些输入影响、各自经过几级逻辑。
   - **只指定起点（`Auto ends`）**：想知道某个输入或控制信号能影响哪些下游终点。
2. **阅读 `Path information` 报告**：
   - 报告按起点/终点汇总**最短级数**与**最长级数**（支持点击条目定位画布对象）。
   - 明确区分概念：Show Path 计算的是**结构连通性与逻辑级数**，物理延迟与 Slack 仍以第 5 节的 Timing 为准。
3. **与 `Focused` 联动裁剪**：
   - 当路径并集依然较大时，可以在 Show Path 结果上叠加 `Focused` 进一步限制画布显示范围；落在当前 Focused 之外的端点会在报告中标记为 `outside Focused`，不会丢失信息。

### 现场演示步骤

1. 切回 `compare_demo`，打开上下文栏 `Show Path`（或 `Navigator → Path`）。
2. 添加输入端口 `a` 为 Start、输出端口 `y` 为 End，点击 `Apply`，观察高亮路径（`a → u_join → u_parity → y`）及报告中的级数（2 级）。
3. 清空 `Starts`、保留 End = `y` 重新点击 `Apply`，查看 `Path information → Auto starts` 列出所有能到达 `y` 的输入及各自级数（`a / b / c` 为 2 级，`\probe[1]` 为 1 级）。

> **口播衔接**：“单份网表的定位、时序、聚焦和路径追踪都已经串起来了。下面把这套方法直接搬到两个版本的对比场景——Compare。”

---

## 9. Compare：把单图阅读方法迁移到双图

### 分享具体内容

1. **进入与配对**：
   - 点击顶部 `Compare` 进入双图模式；系统会自动推荐同名前缀或常见后缀（如 `_Flex`、`_orig`、`_new` 等）配对。
   - 分别选择 `A` 和 `B` 并点 `Apply`；支持 `Left / Right`（默认）和 `Top / Bottom` 分屏，A 始终在左/上、B 在右/下。
   - 补充：当两版设计来自不同文件时，可直接用 Compare 配置行的 `A files` / `B files` 分别为两侧独立导入网表与专属时序报告。
2. **同步联动与复用功能**：
   - `Sync & cone` 中默认开启 `Sync pan / zoom`（同步平移缩放）、`Center match on click`（点击一侧同名对象自动居中另一侧）和 `Sync Focus roots`（同步聚焦根）。
   - **`Output cone`（最实用功能之一）**：直接选一个两侧共有的输出端口，一键同步抽取两侧的上游逻辑锥，配合 `Output depth` 逐层对照差异。
   - `Navigator → Design` 并列展示两侧单元总数、门类型分布、逻辑深度、最大扇出及差值。
3. **正确理解差异高亮（防误读）**：
   - **蓝灰实线**表示共有门类型或同名线网。端口还核对方向和位范围。
   - **棕橙虚线**提示单侧门类型、线网或未匹配端口。例如一侧使用 `NAND3`，另一侧拆成 `AND3 + INV`。
   - **紫色轮廓或连线**标出选中项及对侧对应项。时序徽标中的红色 `!` 提示 Slack 低于阈值。
   - 演示 `Help → Compare legend`。门类型相同的实例可以有不同名称，功能等价性需要单独验证。

### 现场演示步骤

1. 进入 `Compare`，选 A = `compare_demo`、B = `compare_demo_Flex`，点击 `Apply`。
2. 观察结构差异高亮：`NAND3_X1`（A 侧）与 `AND3_X1 + INV_X1`（B 侧）标红，两侧共有的 `XOR2_X1` 与端口/线网标绿；在 B 侧顺便验证 `assign y = result` 的表现。
3. 观察两侧叠加的 Timing：A 侧 `y` 为 `-0.04`（违例），B 侧 `y` 为 `+0.015`（通过），直观展示“结构改写 + 时序改善”的对比效果。
4. 在 `Sync & cone → Output cone` 中选择 `y`，演示双侧同步逻辑锥对比；切到 `Navigator → Design` 看两侧统计差值。

> **口播衔接**：“前面都在看综合映射后的门级网表。其实我们刚学会的搜索、Focused 和 Show Path，可以直接无缝迁移到综合更早阶段的 AIG 图上。”

---

## 10. AIG：先复用操作，再讲特有分析

建议按“模型差异 → 复用操作 → Level 报告 → 特有结构分析”四步展开，基础缩放/搜索/聚焦操作不再重复教学：

### 分享具体内容

1. **AIG 模型与输入方式**：
   - 解释 AIG 图元：节点均为 2 输入 **AND**，边分为实线（正相）和**虚线（反相/补边）**，底部为 PI、顶部为 PO，信号流向**自下向上**（与网表从左到右不同）。
   - 入口：`File → AIG + Level → Open AIG…`（或在 `Open design…` 中直接打开，支持 ABC AIG DOT 和平坦两输入组合 BLIF）；大图同样支持先勾选 `Open AIG in Search-first`。
   - 面板对照：左侧多出 `Objects`（与 `Names`，用于查看 BLIF 注释名称映射）；右侧 Inspector 精简为 `Connections / Analysis / Source`；上下文栏可用 `View` 切换 `Standard`（原始 AND + 反相边）与 `Logic View`（折叠展示识别出的高级逻辑结构）。
2. **复用搜索、Focused 与 Show Path**：
   - 搜索输出、建立多根 Focused、用 Show Path 查起止点路径的操作与网表一致。
   - 关键区别：**AIG 的路径级数按 AND 节点计数，反相边不额外计级**。
3. **叠加 `.level` 层级与裕量报告**：
   - 入口：`File → AIG + Level → Open levels…` 或 `Paste levels…`（也可在 `Open design…` 中与 BLIF 一同选中配对导入）。
   - 两种能力：既可以用两列简写（如 `n0 3`）指定主输入初始到达层级并向下游传播拓扑层级，也可以导入完整 `point at_level rt_level slack_level` 报告在 `Inspector → Analysis` 查看逐点层级裕量。
   - 强调单位是**逻辑层级（Level）**，而非网表的物理时间（ns）。
4. **AIG 特有结构分析与多图切换**：
   - `Navigator → Analysis → Reconvergence`：列出当前可见子图中的重汇聚路径（点选高亮，点 `Locate` 才移动视口；若出现 `Partial results` 表示触发有界截断）。
   - `Navigator → Analysis → Blocks`：自动识别并按 `XOR2 / XNOR2 / MUX2` 筛选组合逻辑块；配合 `Settings → AIG overlays` 可在画布叠加逻辑块标签、关键路径与高扇出标记。
   - 多份 AIG 对比：通过 `Add AIG file(s)…` 可在同一页追加多份 AIG 并从顶栏选择器快速切换（每份 AIG 独立保存各自的 `.level`、选区和视口）。

### 现场演示步骤

1. 打开 [aig_structure_demo.blif](../examples/aig_structure_demo.blif)，先指出自下向上流向与虚线反相边。
2. 打开 `Show Path`，搜索 `y` 并添加 `po` 行为 End，点 `Apply`：查看 `Auto starts` 级数（`a = 4、b = 4、c = 4、s = 2`）。
3. 打开 `Navigator → Analysis`，展示默认检出的 **6 对重汇聚** 与 **3 个逻辑块**（XOR2、XNOR2、MUX2），并在上下文栏切换 `Standard` ↔ `Logic View` 对比可读性。
4. 通过 `Add AIG file(s)…` 或 `Open design…` 同时打开 [aig_mapped_names.blif](../examples/aig_mapped_names.blif) 与 [aig_mapped_names.level](../examples/aig_mapped_names.level)：在 `Names` 页演示按设计名（如 `demo/parity`）查信号，在 `Inspector → Analysis` 查看 `n0` 初始层级 `3` 的传播结果及 `n3` 的 `slack_level = -1`。

> **边界提示**：同页多份 AIG 为切换查看，当前不支持 AIG 并排 Compare；输入不支持二进制 `.aig` / `.aag`。详见 [AIG 教程](guide/07-aig-workspace.md)。  
> **口播衔接**：“分析完之后，怎么把现在的视图、路径结果存下来发给同事，或者下次接着看？最后两分钟看下保存与排错入口。”

---

## 11. 保存结果与上手练习

### 分享具体内容

1. **导出与快照**：
   - **Export SVG**（`File → Export & snapshots → Export SVG`）：导出带内嵌样式的独立 SVG，适合贴进文档、PPT 或发给同事评审；Show Path 报告也会附带在导出结果中（Compare 单侧可在 `Path information` 内导出该侧 SVG）。
   - **Layout Golden**（`Save Golden` / `Load Golden…`）：保存 Netlist Single 工作区的布局、旧存档或 Debug `Adjust` 微调、Focused 深度与路径查询（v4），下次加载同一网表时自动校验指纹并无损恢复。
   - 顺带提一句：同一浏览器标签页刷新会自动通过 `sessionStorage` 恢复当前状态，不用担心误刷新丢失现场。
2. **异常排错入口**：
   - 指一下底部状态栏的 `Diagnostics` 与 `Log`（Process Log）：导入失败、语法告警或时序漏配时，在这里按 Phase/Level 查看明细，并可一键导出脱敏 JSONL 日志反馈问题。
3. **给听众留两组课后上手练习**：
   - **练习一（网表全流程）**：打开 `two_equivalent_style_modules.v` + `compare_demo_timing.txt` → 搜索 `u_join` 看连接与负 Slack → 用 Focused 调深度 → 用 Show Path 查到 `y` 的级数 → 切 Compare 对比 `compare_demo_Flex` 的 Output cone。
   - **练习二（AIG 全流程）**：打开 `aig_structure_demo.blif` → 查到 `y` 的路径级数 → 看重汇聚与 XOR/XNOR/MUX 识别 → 切换 `Logic View` 并导出 SVG；再尝试一起打开 `aig_mapped_names.blif` + `.level`。

---

## 分享时的节奏与控场建议

- **主案例贯穿到底**：第 3–9 节尽量只用 `two_equivalent_style_modules.v` + `compare_demo_timing.txt`，避免频繁换文件打断听众注意力。
- **先抛问题，再点按钮**：每个功能前先说一句具体问题（如“为什么 `y` 违例了？”“从 `a` 到 `y` 有几级？”），再操作界面给出答案。
- **层层递进**：先单对象再多对象、先 Single 再 Compare、先 Netlist 再 AIG，让听众始终在复用前面刚学会的操作。
- **时间紧张时的裁剪策略**：必讲 1、2、3、4、5、7、8、9 与 10 的基础部分；把 SSH 远程工作台、`ngb.tcl`、复杂 STA/Level 格式细节、`Cell Config` 完整配置和 Debug `Adjust` 调试留到会后问答。
- 演示示例来源与构造说明见 [examples 说明](../examples/README.md)；所有教学 Timing / Level 数值仅用于演示操作与显示机制。
