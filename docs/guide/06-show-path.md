# 6. Show Path 路径追踪与级数

> 返回 [完整使用教程目录](../USER_GUIDE.md) · 上一章：[5. Timing 时序标注与 Compare 双模块对比](05-timing-and-compare.md)

**Show Path** 同时支持 **Netlist（Single 与 Compare A/B 两侧）** 与 **AIG** 工作区，用于抽取指定起点与终点之间的连接路径并集。Netlist 默认追踪当前模块，也可按实例跨层追踪。当前模块和 AIG 路径报告提供级数范围。

---

## 6.1 打开入口与指定端点

可通过以下任一方式打开或添加端点：

- 首次点击上下文工具栏的 **`Show Path`**（或直接切换至 `Navigator → Path` 页签），在 `Find an endpoint` 中搜索对象，逐项加入 **`Starts`** 或 **`Ends`**，再点击 **`Apply`**。已有报告时，`Show Path` 会直接打开报告；使用报告底部的 **`Edit query`** 返回端点编辑。
- 在顶部全局 `Search` 下拉结果右侧点击 **`Add…` → `Add as start` / `Add as end`**。
- 选中画布对象后，在右侧 `Inspector` 顶部快捷操作区点击 **`Add as start`** 或 **`Add as end`**。

在候选列表内向下滚动，接近末尾时会自动加载下一批。`More available` 表示仍有后续候选，若显示 `Load more` 也可直接点击。加载失败时点 `Retry`，无需重填已选端点。点候选旁的 `Start +` 或 `End +` 加入草稿，确认后再点 `Apply` 更新路径。滚动候选、修改搜索词都不会提交草稿。

**支持的对象与约束**：

- **Netlist**：支持当前模块的端口（Port）、线网（Net）、单元（Cell）与明确的引脚（Pin）。Compare 模式下可通过面板顶部的 A/B 选择器指定操作侧（两侧可分别执行与取消路径任务）。
- **AIG**：支持画布节点、原始信号与 BLIF 映射名。
- 遇到同名候选时，可按对象类型、规范化 ID 与极性区分。
- 每端（`Starts` / `Ends`）最多指定 **32 项**。

---

## 6.2 查询模式与级数报告（Path information）

### 跨层路径（Across hierarchy）

1. 在 Netlist 的 Path 面板勾选 **Across hierarchy**。搜索端口、线网、单元或引脚，例如 `top/u_cpu/u_alu/u_gate/Z`。重复使用同一模块定义时，可按完整实例路径区分两个对象。
2. 把对象加入 Starts 或 Ends，点击 **Apply**。两侧都选时，只显示符合条件的有向路径。只选起点时，在 **Auto ends** 查看向前追踪得到的终点。只选终点时，在 **Auto starts** 查看向后追踪得到的起点。虚线分组标出实例路径，SVG 导出保留这些分组。
3. 选中图中的叶子单元，在 Inspector 点击 **Open in module**，即可打开它所属的实例并定位该单元。按 **Alt+Left** 返回跨层路径。

如果 `top/u1/a` 同时指父层实例引脚（pin）、子模块端口（port）和线网（net），请根据候选的种类、方向及所属层次选择。草稿保留各项身份。端点列表显示 **Partial results** 时，可输入从根模块开始的完整路径，或切到更小的模块再查。完整路径可以定位层次树尚未列出的实例。

时序 JSON 的 `paths` 列表可在 Path 面板的 **STA critical paths** 下开启路径图。同名时可按 ID、根、目标端点和来源区分。Slack 使用当前报告的单位。编辑起点或终点时，展开的列表保留在原处。**Open path schematic** 沿报告的有序途经点约束查询。格式见 [Timing Log 规范](../design/timing_format_spec.md)。遇到方向不明的黑盒或查询预算时，结果标记为 **Partial**，Process Log 记录 `show-path.cross-hierarchy`。路径确实不连通时显示 **No path**。

远程复用路径时，先用 `path draft` 核对根和有序的 `through`，再直接执行 `path apply`。只指定 `--cross-hierarchy` 会使用当前工作区的根并移除草稿的途经点，回执的 `discardedConstraints` 列出移除的条件。

**Starts** 和 **Ends** 分别标出符合全部途经点约束的连接。显式选择的引脚和位范围保留在端点名称中，可在详情、复制列表和导出图中区分同一实例的不同引脚。已证实的端点为 **reachable**，完整搜索排除连接后为 **unreachable**，搜索受限且无法判断时为 **unknown connection**。绘图数量受限时，已证实的连接仍可显示为 **reachable · not drawn**。跨层追踪不计算级数，报告、复制列表和导出图中的 **—** 表示无级数数据。可按名称排序，无法使用 **From this start** 或 **Object levels**。远程报告返回 `distancesAvailable: false`，级数请求返回 `DISTANCES_UNAVAILABLE`。

跨层查询按已证实的端口映射穿过子模块，遇到寄存器时停在对应引脚。黑盒内部的未知连接和因预算不足而尚未检查的对象都不会列为自动端点。按顺序经过指定对象的路径需要同时指定起点和终点。查询失败保留原画布。取消或被后续操作替代的查询不会提交迟到结果。

### 当前模块与 AIG 路径

点击 **`Apply`** 后，系统按端点组合执行路径提取，成功后自动打开 `Path information` 宽报告窗口：

报告独立于左侧查询编辑区，以 36px 行高对齐展示 **Object、Min levels、Max levels、State**。可直接在正文内连续滚动。顶部标明所属模块或 Compare 侧、**Applied query** 和结果状态。修改或删除端点后会显示 **Unapplied changes**，报告仍对应上次应用的查询，直到再次点击 Apply。空白的一侧会说明自动追踪方向。

- **默认排序**：Starts / Auto starts 按到终点的最长级数从大到小，Ends / Auto ends 按从起点的最长级数从大到小，Object levels 按从起点的最长级数从小到大。排序菜单可切换最短、最长或名称升降序；名称中的数字按自然顺序排列。
- **搜索报告**：`Filter reported objects` 只过滤报告，不改变查询或画布；匹配数量相对于全部已报告对象。未知距离和不可达对象分别放在有效数值后。若端点列表被预算截断，会保留总数与截断提示，排序不代表未报告部分的全图排名。
- **查看详情与定位**：点击一行查看距起点/终点的最短和最长级数，以及 Copy、Locate、From this start。长名称可悬停查看或点击 Copy 复制。方向键、Home/End 和 PageUp/PageDown 可选择列表项；Locate 或 Enter 成功后会选中并定位可见画布对象，同时关闭报告，定位失败则保留报告并显示错误。
- **关闭、重开与编辑**：点击 **Close** 或按 **Escape** 返回画布，不会清除查询。通过 **Show Path**、**Open Path** 或 Path 面板中的 **Open path information** 重开同一报告时，筛选、排序、选中项和滚动位置保持不变。点击 **Edit query** 返回 Navigator 修改端点，再次 Apply 后打开更新的报告。
- **复制列表**：`Copy list` 复制当前筛选和排序后的全部报告行，包含列标题、两种距离、连接状态和截断说明，可粘贴到问题记录或表格中。它不受屏幕可见行数限制。

- **同时指定 Starts 与 Ends**：画布仅展示从任一起点可达任一终点的路径并集。
- **仅指定 Starts（留空 Ends）**：向扇出方向追踪至没有可继续连接的自动终点（`Auto ends`）。Netlist 不会因为遇到寄存器、黑盒或 module 实例而停止。
- **仅指定 Ends（留空 Starts）**：向扇入方向回溯至没有上游连接的自动起点（`Auto starts`）。
- 报告同步列出自动边界、不可达端点与预算截断情况。

Netlist 使用与绘图共享解析的引脚方向和实际连接。每个实例的有效输入均连接到有效输出，无需 Liberty 或已知布尔功能；矩形或黑盒外形不会截断追踪，已知多输出单元也按这一结构规则处理。选择单输出 cell、它的输出 pin 或对应唯一驱动 net，得到相同的路径和级数；选择多输出 cell 时展开各输出，指定 pin 时只使用该 pin。

方向未知或歧义、多驱动及实际未连接等问题仍会使结果标为 `Partial`，并在 **`Unresolved logic boundaries`** 中列出具体单元、类型、引脚、原因和推断来源，不补造缺失连接。此处表示未解析的连接问题，与 `Display boundaries` 页签中的 Focused 显示裁剪分开；界面及 SVG 最多展示 32 条详情，并保留总数。Process Log 的 `show-path.apply` 警告提供同一查询的有界诊断，导出 JSONL 后可继续核对。

寄存器、黑盒和 module 实例与其它节点一样贯穿。寄存器的数据及控制输入也可沿结构连接到输出；module 实例只按当前层级的接口计作一个节点，不递归展开内部内容。这表示当前层级的结构连通性，不代表内部布尔可激活路径、内部逻辑深度或时序行为。

### 级数（Levels）阅读方式

- **比较各输入到选定终点的距离**：把目标输出加入 `Ends`，留空 `Starts`，点击 `Apply`，在 `Path information → Auto starts` 查看每个输入的 **`To selected end`**。存在多终点或不等长路径时，显示 `最短…最长` 级数区间。
- **查看仅起点查询的自动终点距离**：`To auto end` / `To auto ends` 对应报告列出的 `Auto ends`。
- **查看特定起点到特定终点的距离**：在 `Starts` 或 `Auto starts` 的某一行点击 **`From this start`**，对应终点行的 **`From start`** 即显示从该起点到该终点的最短与最长级数；切换 **`Object levels`** 可查看沿途中间对象的级数。点击 **`All starts`** 恢复从全部查询起点观察。
- **读数与单位**：表格的 Min levels / Max levels 分别表示当前距离的最短/最长级数；选中项详情中的 `2…4 levels` 表示最短 2 级、最长 4 级，不是时间延迟。展开报告正文中的 **`How to read levels`** 可查看计数方式及未知/不可达的解释，说明与列表共用同一滚动区。列表描述路径并集中的对象，排序后不代表一条连续路径。
- **不可达与不确定标记**：无连接时显示 `unreachable`；连接环（包括寄存器反馈环）或方向歧义使距离无法确定时显示 `unknown`。若不支持的输入/输出连接表达式使查询无法确认端点是否连通，端点标为 `unknown connection`，结果为 `Partial`；已确认的连接仍可显示准确级数。合法的空输出连接不属于这类错误。
- 两种距离均从当前起算点之后计数。**AIG** 每经过一个 AND 节点加 `1`，反相边加 `0`。**Netlist** 每经过一个实例或表达式运算加 `1`，包括物理 `BUF` / `INV`、寄存器、黑盒和 module 实例。端口、线网、assign 别名和 Split/Join、cast、resize 等接线转换加 `0`。

---

## 6.3 与 Focused 联动、状态栏控制、保存与导出

- **画布上方状态条（`#pathToolbar`）**：启用 Show Path 后自动显示紧凑状态条，提供 `Open Path`、`Turn off`、`Clear` 快捷操作。`Open Path` 重开宽报告窗口，需要修改端点时使用报告中的 `Edit query`。
- **与 `Focused` 组合裁剪**：可在 Show Path 提取的路径基础上再启用 `Focused` 进一步缩小画面范围。即使部分端点被裁剪到画面之外，它们仍完整保留在 `Path information` 报告中（标为 `outside Focused`），并在 `Display boundaries` 中列出当前画布的截断点与旁路输入。
- **`Turn off`、`Clear` 与 `Cancel`**：
  - `Turn off`：暂时关闭路径筛选并恢复原视图，**保留已编辑的端点草稿**。
  - `Clear`：清除全部端点与查询。
  - 两者均支持视图历史撤销（`Ctrl+Z`）；耗时查询运行中可点击 `Cancel` 中止。
- **保存与导出**：
  - 使用 `File → Save Golden` 可将 Single 工作区和 Show Path 查询保存为 **Golden v5**。重新加载同一源码时，可恢复连接模式和仍可识别的查询端点。
  - 点击 `Path information` 中的 **`Export SVG`**（或 Single 下 `File → Export SVG`），导出的独立 SVG 会在图下方附上当前路径查询摘要；**Compare 模式下可通过此入口分别导出 A 侧或 B 侧的 SVG**。
  - 远程命令 `path find <文本> --page-number <N>`、`ui page path-search <N>` 可定位端点候选。`path report --page-number <N>`、`ui page path-report <N>` 用于当前排序和筛选后的报告。两者都从第 1 页起，每页最多 20 项。
  - `path report` 的 `reported` 是已报告总数，`matching` 是符合当前 `filter` 的行数，`sort` 表示排序。结果为空时可用 `path report levels --clear-filter` 清除该表的筛选。页码越界会明确报错。
  - 复制、定位和选择距离起点时，先匹配报告行的精确键，再匹配规范 ID，最后匹配名称。同名多解时从候选中选择完整键。单个 AIG 复合键可直接作为 `path apply --to` 的一个参数。传多个键时把每个键保留为字符串，使用 `JSON.stringify([key1, key2])` 生成列表，单元素列表写作 `JSON.stringify([key])`。
  - AIG 下 `path locate` 的 `location` 为 `object` 时定位对象，为 `display-boundary` 时只把镜头移到裁剪边界，保留已有选区。`selectionChanged` 表示选区是否发生变化。没有连通路径时，用空画布上的 `Edit endpoints` 回到搜索框调整原查询。
  - 跨层查找遇到上限时，最后一页返回 `partial: true`，`coverage` 说明限制原因和已查范围。遇到同名候选，请把目标行的 `key` 传给 `path add`。

---

## 6.4 实战复现示例

### 示例 1：复现 BLIF 映射名中的 XOR 逻辑深度

1. 打开 [`examples/aig_mapped_names.blif`](../../examples/aig_mapped_names.blif)。
2. 打开 `Show Path`，搜索 `input_a` 并将该 PI 加入 `Starts`；再搜索 `n4` 并将该 PO 加入 `Ends`，点击 `Apply`。
3. 在 `Starts` 列表中，`input_a` 的 `To selected end` 为 `2 levels`、`From start` 为 `0 levels`；在 `Ends` 中 `n4` 显示距起点 2 级。
4. 再将 `n3` 加入 `Ends` 并重新点击 `Apply`，起点的级数范围更新为 `1…2`。
5. 若此时将 PO 设为 `Focused` 根且把 `Fanin` / `Fanout` 均设为 `0`，报告中仍可读到完全一致的级数数据。

### 示例 2：核对多输入到单输出的逻辑级数

1. 打开 [`examples/aig_structure_demo.blif`](../../examples/aig_structure_demo.blif)。
2. 打开 `Show Path`，搜索 `y`，点击 `po` 行的 `End +`，留空 `Starts` 并点击 `Apply`。
3. 在 `Path information → Auto starts` 中可以看到各主输入到 `y` 的逻辑级数：`a = 4`、`b = 4`、`c = 4`、`s = 2`。
4. 使用 `Focused` 仅保留其中一个输入，其余输入在报告中仍完整保留并标记为 `outside Focused`。

### 示例 3：无 Liberty 的 SOP 组合逻辑追踪

本例使用源码仓库的回归网表 `tests/fixtures/mapped/sop/sop_002_mapped.v`，不随离线发行包分发。源码用户可直接使用该文件；离线包用户先在可联网环境从 [v1.8.1 样例源码](https://github.com/11234201/NetlistGraphBuilder/blob/v1.8.1/tests/fixtures/mapped/sop/sop_002_mapped.v) 另存为 `.v`，再带到运行环境。无需额外准备文件的练习可使用上面的两个随包示例。

1. 打开已准备好的 `sop_002_mapped.v`，使用模块 `tc` 的 Whole 视图，不加载 Liberty。
2. 打开 `Show Path`，将 cell `_203_` 加入 `Ends`，留空 `Starts` 并点击 `Apply`。
3. 回溯应贯穿 `_201_`、`_202_`、`_162_`，继续追踪到当前层级的实际源端；路径经过寄存器、黑盒或 module 实例时也继续贯穿。
4. 分别将 End 替换为 pin `_203_.ZN` 和 net `fanout_comb[0]`，路径成员和自动起点的级数应与选择 cell 时一致。

### 示例 4：按实际实例追踪跨层路径

通过 `File → Netlist + Timing → Paste netlist…` 导入下例，无需 Liberty：

```verilog
module hierarchy_path_walk(input a, output left_y, right_y);
  path_leaf u_left(.a(a), .y(left_y));
  path_leaf u_right(.a(a), .y(right_y));
endmodule
module path_leaf(input a, output y);
  BUF_X1 u_buf(.A(a), .Z(y));
endmodule
```

1. 选择顶层 `hierarchy_path_walk`，打开 Show Path 并勾选 `Across hierarchy`。
2. 搜索完整端口名 `hierarchy_path_walk/a` 并加入 Starts；搜索 `hierarchy_path_walk/left_y` 并加入 Ends，再 Apply。
3. 核对路径图只包含 `u_left` 分组中的 `u_buf`，报告关注已确认的连接与边界，跨层距离列留空。
4. 选中 `u_buf`，在 Inspector 点击 `Open in module`，核对上下文为 `path_leaf @ u_left`，再按 `Alt+Left` 返回。重新编辑查询，把 `hierarchy_path_walk/right_y` 作为另一个 End 后 Apply，图中应出现 `u_left`、`u_right` 两个分组；两个 `u_buf` 属于不同实例。
5. 从 Path information 导出 SVG，检查实例分组和查询摘要。也可在 `Settings → Display → Renderer` 手动切换 Canvas，继续定位同一来源对象；Auto 下此类路径图使用 SVG。

---

> 下一章：[7. AIG 工作区完整指南](07-aig-workspace.md)
