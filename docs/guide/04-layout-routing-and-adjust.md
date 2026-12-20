# 4. 布局引擎、显示选项、不布线 Net、Adjust 与导出恢复

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[3. 网表浏览、搜索、层次导航、Focused 与重收敛分析](03-netlist-navigation-and-views.md)

本章介绍网表的离线布局引擎与间距调节、显示与大图简化选项、指定 Net 不布线、`Adjust` 手工校准，以及独立 SVG 导出、Layout Golden 快照与状态恢复机制。

---

## 4.1 布局引擎选择与自动降级

`Settings → Layout → Provider` 提供两种完全离线运行的网表布局引擎：

- **`AnchorLayered`（默认）**：内置物理锚点分层布局与正交布线引擎，Single 与 Compare 共用同一流水线。失败时记录诊断并尝试一次 `ELK`。
- **`ELK Layered (Experimental)`**：本地内置的 Eclipse Layout Kernel（`elkjs 0.11.1`），提供不同的初始排布。ELK 失败时结束本次布局并显示诊断。

**首选项与降级规则**：

- 新会话与命令行启动默认使用 `AnchorLayered`。自动降级仅影响当次布局，主动取消会结束本次操作。
- 旧会话中保存的 `Simple` 或非法引擎首选项在恢复时迁移到 `AnchorLayered`，同时恢复已有的网表、视口和可用导航状态。命令中显式指定这些已退役或未知的引擎会收到错误。
- 迁移无需手工清空浏览器存储；可在 `Log` 中查看 `layout.provider-preference-migrated` 记录，再在 `Provider` 中确认当前引擎。有效的旧 `ELK` 首选项会继续保留。旧 Golden 的坐标兼容处理见 [4.6](#46-导出-svglayout-golden-与状态恢复)。

---

## 4.2 单元间距与垂直引脚转角

在 `Settings → Layout` 中可调节单元间距：

- **`Cell spacing`**：控制单元、输入端口、输出端口间的水平/垂直间距与拥塞留白，默认 `8 px`，范围 `4–320 px`（调大可拉开密集单元并扩展走线通道）。

单元间距支持**滑块拖动**与**数字直接输入**：输入数字并回车或失焦提交后，自动四舍五入吸附至最近的 **4 的倍数**并限制在合法区间内（如输入 `29` → `28`，输入 `30` → `32`；空值或非法字符恢复上一次有效值），修改后立即重排当前视图。

**垂直引脚（Top / Bottom Pin）末段转角保护**：当导线连接至单元顶部或底部引脚（如触发器清零/置位端或测试引脚）时，即便水平距离极近，正交布线器也会强制保留可见的垂直末段引导折弯，防止末段重叠难辨（`Adjust` 拖拽释放后同样生效）。

---

## 4.3 显示选项与大图渲染策略

SVG 和 Canvas 使用同一内容范围，范围可以带负坐标，并包括外伸的引脚、文字、时序徽标和层次框。内容范围改变或切换后端时保留当前阅读位置与实际倍率；`Fit view` 才重新适配内容。面板调宽保持新容器中心所对应的世界点，导出则包含完整内容，与当前缩放和平移无关。

### `Settings → Display`

- **`Renderer`** 可选 `Auto`（默认）、`SVG` 或 `Canvas 2D`，布局引擎保持不变。Whole、Focused 和 Show Path（含跨层、Live）按最终显示图判断。节点数 **超过 1,000** 或物理线段数 **超过 8,000** 时，Auto 选择 Canvas 2D。两个数都在阈值以内时使用 SVG。Compare 的 A、B 两侧各自判断。
  - 显示图包含边界和总线连接节点，规模可能与路径报告不同。清除路径、修改根或切换 Buses/Bits 后会重新判断，缩放和平移不会切换后端。Auto 下独立的 Hierarchy Overview 使用 SVG，Search-first 保留索引页。
  - Canvas 总览会简化形状，放大后恢复细节并支持点击线网标签。需要逐对象悬停提示时可手动选 SVG。旧 Simple 图使用 SVG。Canvas 出错时会尝试切回 SVG，失败详情可在 Process Log 中查看。
- **`Show aliases`**：默认关闭，系统自动折叠纯 `assign` 连续赋值别名链以减少冗余节点；勾选后显式展示 `assign` 别名结构（显式例化的物理 `BUF` 单元始终作为真实单元保留，不会被当作别名折叠）。
- **`Fanout hubs`**：默认开启；对扇出负载数 `≥ 8` 的同源线网自动插入共享中继节点（hub），大幅减少长距离平行干线；取消勾选则逐一展开原始分支。
- **`Connections`**：默认 `Buses` 将连续多位连接合并为总线，保留切片、拼接和复制的位序，并按需显示抽头和汇合点；`Bits` 显示逐位连接，受连接细节预算限制。大宽度连接优先使用 `Buses`，预算或不完整连接提示可在 `Log` 查看。
- **`Gate symbols`** 可一键切换两种风格。普通 MUX 的选择端换边时，会重新测量实际引脚并按当前布局引擎更新布线；只有外形变化、测量几何与端点相同时才复用现有布局。
  - `Rectangles` 中，普通 MUX 为矩形，数据和选择端从左接入。
  - `Conventional` 中，普通 MUX 为梯形，选择端从顶部接入。已识别的 `BUF` / `INV`、`AND` / `NAND`、`OR` / `NOR`、`XOR` / `XNOR` 使用标准门形，反相输出带气泡。子模块及黑盒使用矩形。
  - 接口与位宽已确认的 GTECH 和明确映射的预映射 MUX 在两档均使用梯形和顶部选择端。加、减、乘、除、比较和移位等已确认的 GTECH/预映射与 RTL 算子，在两档都默认显示圆形运算记号；接口或位宽未确认时保持保守外形。
  - 受限 RTL 生成的寄存器保留向量宽度与控制端；时钟三角、低有效气泡、`EN`、`ARST/SRST` 及复位值按实际过程证据显示。常规符号不会为未知时序单元猜测复位极性，核对示例见 [受限 RTL 过程](02-import-and-libraries.md#受限-rtl-过程)。
- **门类型标题**　实例显式标题优先。按名称识别时，画布可用类型名开头或中间的功能核心作为标题。识别出算子接口后，画布显示算子符号。例如，`ALPHA_ADFFR_PN_CELL` 的名称核心是 `ADFFR_PN`，当引脚为 `clocked_on`、`next_state`、`clear` 和 `Q` 时，标题显示 `DFF`。Inspector 保留完整的 `cell type`。仅凭名称无法确认时钟边沿、复位极性或路径连通性。

切换与核对步骤：

1. 打开网表，在 `Settings → Display → Connections` 选择 `Buses` 或 `Bits`，等待状态栏完成布局后检查总线或逐位端口。
2. 在 `Gate symbols` 选择 `Conventional`。对已验证的普通 MUX，确认选择线从顶部接入；切回 `Rectangles` 后从左接入。未知或接口未验证的单元保持保守外形，以 Inspector 的来源和接口说明为准。
3. 用顶部 `←` / `→` 或 `Ctrl+Z` / `Ctrl+Y` 撤销、恢复显示切换。源对象的选区按源身份保留；仅属于某种显示模式的抽头、汇合点或派生干线消失后，选区可能清除。

`Gate symbols` 是 Single 与 Compare 共享偏好；`Connections` 分别保留 Single 和 Compare 的选择。在 Compare 中修改 `Connections` 会同时应用于 A/B，返回 Single 后使用原来的 Single 模式。切换时先准备完整新画布，Compare 两侧一起更新；若切换失败或被新操作取消，保留原画布与已生效设置，实际失败原因见 `Log`。

**核对两种渲染后端。** 打开一个网表，选中单元并放大到可阅读尺寸，在 `Renderer` 中依次选择 `SVG`、`Canvas 2D`，检查选区、引脚、标签和阅读位置保持对应。可继续用滚轮、空白拖动、搜索定位与 Inspector 追踪；两种后端都支持 SVG 导出。Canvas 不可用或绘制失败时会尝试 SVG 回退，原因记录在 `Log` 的 Render 条目；若回退也失败，需查看对应错误详情。

Renderer 选择仅用于当前页面，不写入 Session 或 Golden。需要重载后固定后端时，可在 URL 加入 `?renderer=canvas` 或 `?renderer=svg`；已有查询参数则用 `&renderer=…`。例如调试页面可使用 `?debug=1&renderer=canvas`。Canvas 的可见区域绘制不等于裁剪设计，完整内容仍可搜索、定位和导出。

### 渐进式渲染与分组折叠退役说明

- 使用 SVG 时，可见节点与连线总数达到 `400` 就启用可取消的**分批渐进渲染**。拖动或过渡预览中可临时省略接点或跨线装饰，完成后恢复相应标记、标签与点击热区。当前网表连接明确时使用接点圆点，歧义或旧几何使用跨线桥。
- **分组折叠已退役**：结构分组折叠（Group collapse/expand）已退出产品路线；大图统一通过完整图、`Search-first` 或 `Focused` 局部图浏览（旧存档中的折叠字段仅作向后兼容忽略）。

---

## 4.4 指定 Net 不布线（Net routing）

对于 `clk`、`reset` 等高扇出全局网络或任意干扰读图的线网，可单独关闭其几何连线绘制：

1. 点击画布中的导线，或在单元 `Inspector → Connections` 中点击目标 net 名称。
2. 在 `Inspector → Connections → Net routing` 区域取消勾选 `Route net`。

**行为说明**：

- 默认所有 net 均参与布线；同一信号链上的 `assign` 别名会同步隐藏或恢复，而赋为相同常量的独立 net 互不影响。
- 隐藏几何导线后，单元引脚标记、Inspector 连接详情、`Focused` 锥体追踪与重收敛逻辑分析均保持完整。
- 隐藏后仍可通过顶部 `Search` 或相邻单元的 `Connections` 列表重新选中该 net 并勾选 `Route net` 恢复连线。
- Compare 模式下 A/B 两侧独立维护各自的隐藏 net 集合。该设置支持视图历史、模块切换、Single 标签页刷新恢复、Golden 存取与 SVG 导出；执行 `Settings → Layout → Reset view overrides` 会一并恢复所有被隐藏 net 的布线。
- 总线区间选区及显示用的 Split/Join 派生干线没有独立 `Route net` 开关。需要隐藏连线时，从 Connections 选择提供 `Net routing` 控件的真实 net；远程 `net route` 同样不支持单独关闭一个显示区间。

---

## 4.5 Adjust 手工校准

`Adjust` 已收为默认关闭的 Debug 功能。调试时在页面 URL 加入 `?debug=1`（已有查询参数则追加 `&debug=1`）并重新加载，再点击上下文栏的 `Debug: Adjust` 进入或退出编辑。普通页面不显示按钮和 Adjust 页签，不能拖动或修改实例覆盖。该能力不随会话或 Golden 恢复；`AnchorLayered` 和 `ELK` 共用相同编辑门禁。

- **拖拽移动节点**：按住任意单元或端口拖动，过程仅更新轻量级预览并弱化关联导线，支持网格吸附与相邻引脚水平对齐吸附；松开鼠标后仅对受影响的关联导线执行正交避障重布线。节点可越过 `(0,0)` 向任意方向移动，整幅内容也可以位于负坐标区；其它独立组件保留原坐标，画面不会因内容边界改变而重新 Fit。新工作区不再为编辑统一下移自动图；旧工作区的兼容留白也不构成编辑边界。
- **调整节点尺寸（`Inspector → Adjust → Size`）**：修改 `Width`（`24–420 px`）与 `Height`（`12–260 px`）后，点击 `Apply size` 或在输入框内按 Enter 提交两项尺寸。`Reset size` 恢复自动计算尺寸。
- **覆盖单实例显示属性（`Properties`）**：可针对当前选中单个实例临时覆盖 `label`、`title`、`subtitle`、`gateKind`、`inferenceSource`，`Reset properties` 恢复默认值（如需按 `cell type` 批量复用请使用 `Cell Config`）。
- **覆盖单实例引脚方向（`Pin directions`）**：可将当前选中实例的某个引脚临时指定为 `input` 或 `output`，便于验证局部连接与布线效果；`Reset pin directions` 清除临时覆盖。
- **重置全部覆盖**：`Settings → Layout → Reset view overrides` 一次性清除当前视图的位置、尺寸、实例属性、引脚方向及不布线 net 覆盖（Compare 模式下同时作用于 A/B 两侧）。

---

远程 `adjust mode/move/size/property/pin` 及各 reset 命令同样要求页面已显式开启 Debug，否则返回 `DEBUG_REQUIRED`，不会修改工作区；开启 Debug 后还需启用 Adjust。`layout spacing` 仅保留 `--cell`，旧 `--wire` 请求会明确拒绝。

移动位置接受有限正值、负值和 0。null、空串、布尔与非有限值会被拒绝；如数值大到空间索引已无法保持可靠精度，也会保留原图和相机并在 Log 给出原因。自动派生的 bus Join 仍受原碰撞检查与有界重布线预算约束，不能放置时保留有效的原位置。

## 4.6 导出 SVG、Layout Golden 与状态恢复

普通模式仍支持 Golden、SVG、`Route net`、`Reset view overrides` 和 Cell Config。旧 Session/Golden 的有效位置、尺寸、显示属性与引脚覆盖继续恢复；它们不会开启 Debug。`Wire spacing` 已退役，旧 `wireLanePitch` 字段在策略归一化时忽略。

新打开或粘贴网表以替换设计时，兼容字段 `topPadding` 归零，Cell spacing 等有效偏好保留；追加设计文件或 Compare 合并继续沿用当前值。切换同一设计的模块、Focused、Compare，或执行 `Reset view overrides`，也不会改变该值。它是旧布局的兼容字段，没有新增调节控件。旧 Session v1/v2、Golden v1～v5 缺布局策略或 padding 时按旧默认 160 恢复；旧显式值继续按原数值转换与 0～800 范围处理，包含明确的 0。保存的绝对节点坐标不会再叠加一次留白。

SVG 和 Golden 使用开始导出时已生效的视图。生成期间切换模块或视图，不会改变本次导出的内容。要停止生成，请点击导出活动条的 `Cancel`。取消后不会触发下载，已交给浏览器的文件需在浏览器下载列表中管理。

### 导出独立 SVG（`File → Export SVG`）

Single 视图下点击 `File → Export SVG`，将当前画布（整图或 Focused 局部图）导出为自包含 `.svg` 文件，内嵌完整导线、接点或跨线装饰、标签、时序徽标与 CSS 样式，离线可用。导出使用当前 `Connections`、`Gate symbols` 和时序显示策略；即使当前使用 Canvas，也导出完整矢量 SVG，包含负坐标内容，不受当前窗口、平移或缩放裁剪。Compare 模式下可在 `Show Path → Path information` 中导出所选 A 侧或 B 侧的 SVG。

在只建立了索引的 Search-first 视图中，`Export SVG` 暂不可用。先从搜索结果打开 Focused 局部图，或打开 Whole 整图，再导出 SVG。此时仍可直接保存 Golden v5，加载后回到 Search-first。

在 `Hierarchy Overview` 中，独立 SVG 会保留直连实线和经过胶合逻辑的虚线。保存 Golden 再加载也会回到总览。普通空模块没有可绘制的单元或端口，无法导出 SVG 或保存 Golden，切换到有节点的模块即可。空的 Show Path 查询结果仍可导出报告。

### Layout Golden 保存与加载

- **`File → Save Golden`**：将当前 Single 模块身份、视图模式、Focused roots、扇入/扇出深度、所有节点位置/尺寸、布局策略、实例覆盖、不布线 net 等恢复数据保存为 Golden JSON（Compare 中不可用）。普通保存不附带导线路径、质量分析、布局差异或 SVG 快照。
- **`File → Save Golden diagnostics`**：仅在 URL 显式启用 `?debug=1` 后显示，额外保存导线几何 `edges`、完整 `diff`（包含质量比较）及 `svgSnapshot`，用于排障和开发比较；无需开启 Adjust。普通 `Save Golden` 即使在 Debug 页面也保持精简。独立 SVG 文件仍由 `Export SVG` 导出。
- **`File → Load Golden…`**：先载入对应网表后再加载 Golden JSON（在 Compare 中加载会退出对比并恢复对应的 Single 工作区）。
- **模块与实例**　保存模块定义后，即使正在查看同名实例，加载时也会回到定义。保存实例时会记录顶层模块与逐段实例路径。即使树中只显示了部分实例，工作台也会在当前网表中逐段核对路径。找不到唯一对应实例时，加载失败并保留原视图。
- **Golden v5** 保存连接模式、符号模式、投影版本和网表源码内容指纹。普通和诊断保存都明确记录当前布局策略的实际 topPadding，包括 0，并沿用现有版本。两者均不保存相机，加载后 Fit。加载继续支持 v1～v5，包括带旧诊断字段的完整存档。两类文件均按当前网表重新计算连接，不回放保存的导线路径。
- **来源匹配**　只有一个源文件时，内容不变就可以改名。多个源文件合并时，请保留每个文件的名称、内容和导入顺序。即使模块同名，文件改名或顺序改变也会导致来源校验失败。看到 `Golden belongs to another source` 时，先按原顺序打开原文件，再加载 Golden。
- **旧布局迁移**：旧版总线抽头/汇合点的坐标可能被跳过，其余兼容坐标继续使用。来自旧 Simple 等布局的坐标也要通过当前引擎与布线规则校验；若旧坐标无法合法布线、当前自动布局通过校验，则恢复自动布局并保留实例语义覆盖，`Log` 给出 `golden.geometry-reset`。自动布局同样无效时恢复失败。迁移坐标或跳过旧显示节点可见 `golden.projection-migrated`，不保证旧折线坐标原样重现。

核对恢复时，可先在 Single 选择 `Buses` 和所需符号模式，等待布局完成后执行 `Save Golden`；再切成 `Bits`，通过 `Load Golden…` 载入刚保存的文件。Golden v5 会恢复保存时的连接与符号模式，再按当前规则生成画布。`Reset view overrides` 清除保存的位置等手工覆盖，返回当前模式的自动布局。

> **注意**：Layout Golden（保存单模块几何布局与实例覆盖）与 `Cell Config`（保存可跨网表复用的单元类型语义）是两种独立 JSON 格式。

### 标签页会话恢复与持久化范围对照

| 数据类型 | 存储位置 | 刷新标签页 | 关闭标签页 | 说明 |
| --- | --- | --- | --- | --- |
| 网表会话（网表、模块、Focused roots/深度、布局引擎/间距/符号、连接模式、视口、Single 选区、不布线 net） | `sessionStorage` | 自动恢复 | 自动清理 | 仅限当前标签页、当前站点地址；Single 与 Compare 的连接模式分别保存 |
| AIG 会话（同页多份 AIG、各图 Level 附件、活动图、Focused、高亮开关、视口） | `sessionStorage` | 自动恢复 | 自动清理 | 超出配额时清除旧存档防止误恢复 |
| `Cell Config` 类型定义 | `localStorage` | 保留 | 保留 | 跨网表生效，可 JSON 导入导出 |
| 工作台界面偏好（面板开关、宽度、最近页签） | `localStorage` | 保留 | 保留 | 按浏览器与站点地址（含端口）保存 |
| Liberty `.lib` 库 | 页面内存 | **需重新加载** | 清除 | 不写入 `sessionStorage` 或 Golden |
| 用户加载的 Timing 报告（含 A、B 侧覆盖） | 页面内存 | **需重新加载** | 清除 | 替换示例时序后刷新，状态栏提示重载报告，示例值保持关闭 |

刷新通常先恢复 Single 画布；重新进入 Compare 时继续使用保存的 Compare 连接模式。需要跨标签页或跨机器保留手工位置、尺寸与实例覆盖时，使用 `Save Golden` 导出文件。

如果保存的模块已不存在，但标签页中的源码还能解析，刷新时会出现 `Open a module from the saved source`。选择模块后点 `Open module`，工作台会从保存的源码重新打开模块，清除原模块的选区、路径、比较、位置和视口。按 Esc 或选 `Start empty` 可以保留原副本，之后刷新可再选择。遇到无法读取的存档或损坏的源码时，工作台保持空白，打开新设计才会替换原副本。

如果刷新前正在对比同一本地网表中的两个模块或实例，打开 `File → Resume Compare` 可继续上次生效的 A/B 配对。菜单会列出两侧目标，长名称可悬停查看。未点 `Apply` 的选择、Compare 选区、Focused 根和视口不会恢复。请按需重新加载 Timing 报告和 Liberty 库。此入口不适用于 Live、快照对比或独立恢复的 Show Path。若配对失效，继续使用 Single，原因可在 Log 查看。

刷新后，Single 会在原视口恢复选中的单元、端口、引脚、线网或总线位段。若原对象已不在当前视图中，画布保留原视口并清空选区。可在 Log 查看 `Saved selection could not be restored` 警告。

**状态栏出现 Unsaved 时，请先保留当前标签页和原始网表。** 可点击 `Retry save` 重试，保存成功后提示消失。如果刷新时浏览器仍有上次成功的副本和本次失败标记，工作台会列出存档名称。选择 `Restore older copy` 打开旧副本，或选择 `Start empty` 后自行打开原文件。即使新旧文件同名，旧副本也可能缺少最新修改。若浏览器连失败标记都无法写入，状态栏会提示刷新可能打开旧设计。

如果首次保存失败，浏览器仅保留了失败标记，刷新时会显示 `No saved copy is available`。选择 `Start empty`，再从原始文件打开设计。

浏览器提示存储空间不足后，切换选区或平移画布不会反复尝试保存同一版网表。可在空间可用后点 `Retry save`。打开新设计、追加文件和离开页面时仍会尝试保存。较大的网表将最近的视图单独保存。若该视图损坏，工作台会使用首次保存该版本时的视图，并在 Log 记录 `session.view-invalid`。

新会话同样明确保存实际 topPadding，避免旧工作区的 160/800 在刷新后被新默认 0 覆盖。新设计替换后的会话保存 0；追加、Reset 或 Focused/Compare 操作后保存仍在使用的值。旧留白兼容不改变 Debug 门禁，也不授予编辑能力。

会话和视图历史同时保存相机的参考范围。同尺寸恢复时保持原屏幕映射；换窗口尺寸恢复时保持中心世界点与实际阅读倍率，边缘可见内容随窗口大小改变。旧档缺少参考范围时沿旧坐标约定解释。损坏或未知版本的相机参考只让画面 Fit，其它有效网表状态继续恢复，可在 `Log` 的 `viewport.frame-invalid` 记录查看原因。Golden 仍在加载成功后 Fit，不保存 camera。

**核对升级后的恢复。** 在 Single 中搜索并选中一个单元，放大、平移后刷新同一标签页，核对当前选区与阅读位置；再调整窗口大小后刷新，检查中心对象与阅读倍率。随后保存 Golden、改变视图并加载该文件：它恢复保存的工作区和有效几何后 Fit，而不是恢复刚才的相机。若要开始无旧版顶部留白的新工作区，用 `Open design…` 或粘贴替换设计；`Add design file(s)…` 继续沿用已有工作区策略。

---

> 下一章：[5. Timing 时序标注与 Compare 双模块对比](05-timing-and-compare.md)
