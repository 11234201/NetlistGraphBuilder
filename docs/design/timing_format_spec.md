# 时序数据输入格式规范（Timing Format Specification v1.0）

## 1. 背景与设计目标

为支持 **Netlist Graph Builder** 与主流及自研 EDA 工具（逻辑综合、局部重综合、物理布局布线、静态时序分析 STA）的深度集成，项目决定**全面废弃早期临时定义的 `legacy timing`（`inst <...> pin <...>`）与 `Global/Local 边界表格` 解析逻辑**，重新建立一套符合 STA 业界惯例、跨阶段通用且极简清晰的时序数据输入规范。

### 核心设计原则
1. **默认极简（Simple by Default）**：默认仅需提供 `point`（时序点）与 `at`、`rt`、`slack` 三个核心指标，零多余语法负担。
2. **按需详细（Opt-in Detailed Mode）**：通过表头或 JSON 可选字段，平滑扩展增量延时（`delay`/`incr`）、转换时间（`slew`）、边沿极性（`edge`）等物理诊断信息。
3. **全阶段贯通**：同一套格式无缝覆盖 **综合映射前（Pre-map）**、**综合映射后（Post-map）** 与 **物理布局后（Post-layout）**。
4. **人机双友好**：同时定义对等的 **列式文本格式（Tabular，适合终端粘贴与 Tcl/C++ 直接打印）** 与 **结构化 JSON 格式（适合 EDA 工具 API 传递）**。

---

## 2. 核心概念与 STA 物理语义约定

### 2.1 什么是 `point`（时序观测点）？
借鉴 Synopsys PrimeTime 与 OpenSTA 报告的核心术语，原理图中的所有时序挂载目标统称为 **`point`**。一个 `point` 可以对应网表中的三类实体之一：
- **`port`**：当前模块的输入/输出边界端口（如 `clk`, `in_data[0]`, `out_valid`）。
- **`pin`**：模块内部单元实例的引脚，采用 `<instance>/<pin>` 层级路径表示（如 `u_alu/u_add_0/A1`, `u_reg/D`）。
- **`net`**：连接端口与引脚的逻辑线网（如 `n_carry_12`, `w_sum[3]`）。

---

### 2.2 关键约定：当 `point` 在 `net` 上时，表达的是 Source 端还是 Target 端？

> **规范定义：当 `point` 指定为一条 `net` 时，其 `at`、`rt`、`slack` 严格定义为该线网驱动源端（Source / Driver Root）的时序。**

#### 为什么必须是 Source（驱动端）而非 Target（负载端）？

在静态时序分析（STA）的时序图（Timing Graph）模型中，假设线网 $N$ 由唯一源端驱动引脚 $P_{\text{src}}$ 驱动，并扇出（Fanout）至 $k$ 个目标负载引脚 $P_{\text{tgt}, 1}, P_{\text{tgt}, 2}, \dots, P_{\text{tgt}, k}$，各扇出支路的物理线延时分别为 $d_1, d_2, \dots, d_k$：

1. **正向到达时间（Arrival Time, $AT$）的唯一性**：
   - 信号从源端注入线网的时刻是唯一的，即 $AT(N) = AT(P_{\text{src}})$。
   - 而在物理布局后（Post-layout，$d_i > 0$），由于不同负载距离驱动源远近不同、RC 寄生不同，到达各个 Target 端的时间为：
     $$AT(P_{\text{tgt}, i}) = AT(P_{\text{src}}) + d_i$$
   - 当 $k > 1$（多扇出线网）时，各个 Target 端的 $AT$ 互不相同，因此**一条 Net 无法用单一数值表达 Target 端的到达时间**，唯有 Source 端的 $AT$ 是唯一确定的。

2. **反向要求时间（Required Time, $RT$）与最差裕量（Slack）的守恒性**：
   - 在 STA 反向传播中，各个 Target 端的要求时间 $RT(P_{\text{tgt}, i})$ 减去各支路线延时 $d_i$ 后汇聚到驱动源端，取最严苛值（以 Setup/Max 分析为例）：
     $$RT(P_{\text{src}}) = \min_{i \in \{1 \dots k\}} \big( RT(P_{\text{tgt}, i}) - d_i \big)$$
   - 由此可得驱动源端的裕量（Slack）：
     $$\text{Slack}(P_{\text{src}}) = RT(P_{\text{src}}) - AT(P_{\text{src}}) = \min_{i \in \{1 \dots k\}} \Big( RT(P_{\text{tgt}, i}) - \big(AT(P_{\text{src}}) + d_i\big) \Big) = \min_{i \in \{1 \dots k\}} \text{Slack}(P_{\text{tgt}, i})$$
   - **重要推论**：无论是否存在物理线延时，**Net 在 Source 端的 Slack 恒等于该线网所有扇出 Target 分支中的最差（Worst）Slack**。

#### 三阶段下的 Net 与 Pin 配合法则

| 设计阶段 | 线网物理延时 ($d_i$) | Source 与 Target 的关系 | 推荐标注方式 |
| :--- | :--- | :--- | :--- |
| **综合映射前 (Pre-map)** | $d_i = 0$（无物理走线，常无具体标准单元引脚） | $AT_{\text{src}} = AT_{\text{tgt}, i}$<br>$RT_{\text{src}} = \min_i RT_{\text{tgt}, i}$ | 直接以 **`port`** 和 **`net`**（或逻辑节点名）作为 `point`。此时 Net 时序即代表该逻辑节点的输出时序。 |
| **综合映射后 (Post-map)** | $d_i = 0$ 或同一线载估算值 $d_{\text{wlm}}$ | 同网各负载端延迟基本一致 | 以 **`port`** 和 **`pin` (`inst/pin`)** 为主，也可直接用 **`net`** 标注整根线的驱动时序。 |
| **物理布局后 (Post-layout)** | 各分支 $d_i > 0$ 且互不相等（含真实 RC 寄生） | $AT_{\text{tgt}, i} = AT_{\text{src}} + d_i$<br>各负载分支时序分化 | **必须以 `pin` (`inst/pin`) 为主**：<br>• 驱动端输出 Pin（如 `u_drv/Z`）体现 **Net Source** 时序；<br>• 负载端输入 Pin（如 `u_load1/A`, `u_load2/B`）体现各分支经过走线 RC 延时后的 **Net Target** 时序；<br>• 差值 $AT(\text{u\_load/A}) - AT(\text{u\_drv/Z})$ 即为该支路的精确走线延时。 |

---

## 3. 详细格式定义

支持 **列式文本格式（Tabular）** 与 **JSON 格式**。解析器根据首非空字符（是否为 `{`）自动识别。

### 3.1 格式一：列式文本格式（Tabular Text，推荐日常粘贴与脚本流式生成）

支持以 **空白字符（空格或 Tab）** 或 **逗号（CSV）** 分隔。

#### (1) 元数据指令行（可选，支持单文件多模块分段）
以 `@` 开头，可置于文件顶部或在文件中间开启新的模块分段（从而支持在同一个时序文件中包含 Compare 视图左右两侧模块的时序）：
- `@module <name>`：开启或切换当前后续行所属的模块作用域（缺省则作为全局通用作用域，匹配当前打开的模块）。
- `@stage <pre_map|post_map|post_layout>`：声明当前所处的工程阶段（缺省为 `post_map`）。
- `@unit <ns|ps>` 指定后续记录的时间单位，缺省为 `ns`。单文件中切换单位时，导入器将所有时间值换算为首条有效记录所用的单位。

多文件合并沿用首份有效数据集的单位。全局阈值与远程 `timing threshold` 始终使用 ns，标注时统一换算到当前数据集的单位。节点与引脚共用严格小于判断。Provider 已归一到 ns 的数据按 ns 判定，来源元数据中的原始单位仅供追溯。快照间的 STA 可比性检查仍要求 corner、mode 和来源单位匹配。

#### (2) 注释与分隔线
- 以 `#` 或 `//` 开头的行为注释行，解析时忽略。
- 纯横线（如 `----`）作为视觉分隔线，解析时自动跳过。

#### (3) 默认简单模式（Simple Mode —— 固定 4 列）
如果未写表头，或表头为 `point at rt slack`（`rt` 列名兼容 `rat`），则按以下 4 列解析：

```text
# 简单模式示例：仅需 point, at, rt, slack 四列
@module alu_core
@stage post_map
@unit ns

point                 at        rt        slack
-------------------------------------------------
# 模块边界 Port
in_a[0]               0.120     0.100    -0.020
out_sum[0]            0.850     0.800    -0.050
clk                   0.000     -         -

# 内部单元引脚 Pin (inst/pin)
u_add_0/A1            0.728     0.717    -0.011
u_add_0/A2            0.406     0.703     0.297
u_add_0/Z             0.825     0.814    -0.011

# 内部线网 Net (代表该 Net 的 Source 驱动端时序)
n_carry_chain_0       0.825     0.814    -0.011
```

#### (4) 详细模式（Detailed Mode —— 表头驱动扩展列）
当需要导入更丰富的物理/时序属性时，只需在表头行显式列出列名（列顺序可自由排列，但必须包含 `point`）：

| 列名（大小写不敏感） | 别名 | 类型 | 含义说明 |
| :--- | :--- | :--- | :--- |
| **`point`** | `object`, `name` | String | **必填**。Port 名、`inst/pin` 路径或 Net 名。 |
| **`at`** | `arrival` | Number / `-` | 信号到达时间（Arrival Time）。 |
| **`rt`** | `rat`, `required` | Number / `-` | 信号要求到达时间（Required Arrival Time）。 |
| **`slack`** | - | Number / `-` | 时序裕量（通常 $\text{slack} = \text{rt} - \text{at}$）。 |
| **`delay`** | `incr` | Number / `-` | **可选（详细模式）**。上一级到当前点的增量延时（门延时或支路线延时）。 |
| **`slew`** | `trans`, `transition` | Number / `-` | **可选（详细模式）**。当前点的信号转换时间（Transition Time）。 |
| **`edge`** | `rf`, `pol` | `r` / `f` / `-` | **可选（详细模式）**。触发最差时序的信号边沿：`r`（Rise 上升沿）或 `f`（Fall 下降沿）。 |
| **`kind`** | `type` | `port`/`pin`/`net` | **可选（详细模式）**。显式指定对象类型，用于极端重名场景下的精确消歧。 |

**详细模式示例（Post-layout 物理阶段排查线延时与 Slew 恶化）：**
```text
@module alu_core
@stage post_layout
@unit ns

point           kind    edge    delay    slew     at       rt       slack
--------------------------------------------------------------------------
u_buf/I         pin     r       0.012    0.020    0.591    0.580   -0.011
u_buf/ZN        pin     f       0.039    0.018    0.630    0.619   -0.011
u_add_0/A1      pin     f       0.098    0.065    0.728    0.717   -0.011
```
> 从上表第三行可见：`u_buf/ZN` 到 `u_add_0/A1` 是一段物理连线，其支路线延时 `delay = 0.098 ns` 且负载端转换时间恶化至 `slew = 0.065 ns`，在原理图上可立即定位出长走线瓶颈。

---

### 3.2 格式二：结构化 JSON 格式（推荐 EDA 工具后台接口集成）

#### (1) 默认简单模式（紧凑数组映射）
键为 `point` 名称，值为 `[at, rt, slack]` 三元数组（缺失值用 `null` 表示）：

```json
{
  "version": "1.0",
  "module": "alu_core",
  "stage": "post_map",
  "unit": "ns",
  "points": {
    "in_a[0]":    [0.120, 0.100, -0.020],
    "out_sum[0]": [0.850, 0.800, -0.050],
    "clk":        [0.000, null,  null],
    "u_add_0/A1": [0.728, 0.717, -0.011],
    "u_add_0/A2": [0.406, 0.703,  0.297],
    "u_add_0/Z":  [0.825, 0.814, -0.011]
  }
}
```

#### (2) 详细模式（对象值映射）
当某个 `point` 需要携带详细属性时，其值可直接写为 JSON 对象（简单数组与详细对象允许在同一个 `points` 字典中混用）：

```json
{
  "version": "1.0",
  "module": "alu_core",
  "stage": "post_layout",
  "unit": "ns",
  "points": {
    "in_a[0]": [0.120, 0.100, -0.020],
    "u_buf/ZN": {
      "at": 0.630,
      "rt": 0.619,
      "slack": -0.011,
      "delay": 0.039,
      "slew": 0.018,
      "edge": "f",
      "kind": "pin"
    },
    "u_add_0/A1": {
      "at": 0.728,
      "rt": 0.717,
      "slack": -0.011,
      "delay": 0.098,
      "slew": 0.065,
      "edge": "f",
      "kind": "pin"
    }
  }
}
```

#### (3) 多模块对比模式（Multi-Module JSON）
当需要在单份 JSON 文件中同时承载多个模块（如用于 Compare 对比视图的 `before` 与 `after` 模块）的时序数据时，支持使用顶层 `"modules"` 字典按模块名分区：

```json
{
  "version": "1.0",
  "stage": "post_map",
  "unit": "ns",
  "modules": {
    "hier_escape_before": {
      "points": {
        "\\stage/n_input": [0.000, 0.250, 0.250],
        "u_stage1/\\u_leaf$0/A":  [0.120, 0.280, 0.160],
        "u_stage1/\\u_leaf$0/Y":  [0.410, 0.350, -0.060]
      }
    },
    "hier_escape_after": {
      "points": {
        "\\stage/n_input": [0.000, 0.220, 0.220],
        "u_stage1/\\u_leaf$0/A":  [0.100, 0.260, 0.160],
        "u_stage1/\\u_leaf$0/Y":  [0.320, 0.350, 0.030]
      }
    }
  }
}
```

---

#### (4) 可选的 STA 关键路径

在 JSON 顶层添加 `paths` 数组可导入完整的关键路径。每条路径需要非空的 `starts` 和 `ends`，并可用 `through` 按信号传播顺序列出必须经过的引脚、端口或线网。名称由打开原理图时的层次连接查询核验。仅提供 `paths` 的文件也可导入。

```json
{
  "module": "top",
  "stage": "post_layout",
  "unit": "ps",
  "paths": [
    {
      "id": "setup-1",
      "label": "Worst setup path",
      "starts": ["top/u_launch/Q"],
      "through": ["top/u_pipe/u_gate/A", "top/u_pipe/u_gate/Z"],
      "ends": ["top/u_capture/D"],
      "slack": -30
    }
  ]
}
```

`rootModuleName` 缺省继承顶层 `module`。`id` 缺省按数组位置生成，`label` 缺省使用路径 ID。`slack` 可省略，合并报告时其单位与时序点一起换算。单次导入及合并结果最多保留 512 条路径，每组端点最多 32 项，端点名称最多 1024 字符。输入不合法时，导入诊断指出对应字段和路径在数组中的位置。

---

## 4. 缺失值、自动推导与名称匹配规则

### 4.1 缺失值与自动推导（Auto-Inference）
1. **缺省占位符**：文本格式中支持使用 `-`、`NA`、`null`、`*` 表示某指标未提供或无约束（在内部 IR 中统一存为 `null`）。
2. **三知二自动补全**：
   - 若提供了 `at` 与 `rt`，而 `slack` 为空（`-` / `null`），解析器自动推导吗？
     **约定**：为尊重 EDA 工具的精确计算（如考虑微小的舍入或特殊检查），若输入显式给出了数值则原样采用；若 `slack` 缺省且 `at`、`rt` 均为有效有限浮点数，则按 $\text{slack} = \text{rt} - \text{at}$ 自动计算并标记 `slackDerived: true`。

### 4.2 对象名称匹配与消歧规则（Graph-Validated Name Resolution）
在扁平化网表（如包含 `\stage/n_input` 的综合后网表）中，**端口（Port）或线网（Net）的合法名称本身可能包含路径分隔符 `/`**。因此，解析器在词法阶段**绝不能盲目按 `/` 强拆 `<instance>/<pin>`**，而必须在 `annotateGraphTiming` 阶段结合当前模块的真实图实体集合进行消歧：

1. **作用域与模块包装名称**：
   - 精确模块名优先，模块和实例名保持大小写敏感；层次类型引用按实际模块定义和源文件归属解析，不剥离模块定义的前后缀来猜类型。
   - 选定实例后，先从所属根模块核对完整的规范路径。若网表同时存在 `u` 和转义实例 `\u:Leaf `，时序点 `u:Leaf/g/Z` 属于后者。只有完整路径无法解析且实际子模块类型吻合时，才兼容旧的 `实例:类型` 显示标签。显式 Provider 路径按已验证的实例名使用。
   - 先用已加载的实例链证明完整或相对路径。没有实例链证据时，报告侧名称可在 `_`、`-`、`.`、`:` 分隔边界上包装一个完整的已知模块名，例如 `build_alu_core_rev7/u/Z`；生成的相对候选仍须命中当前图中的实际对象。
   - 同时命中 `Top` 和 `Top_copy`，或两个源文件中的同名模块时，包装名称不能决定归属。请写出精确模块名、合并后带文件限定的模块名，或从层级树选定实际实例；不会按模块数组顺序任选一个对象。
   - 名称候选与路径深度有固定预算。超限或歧义时保留未匹配诊断；不做无分隔符子串匹配。`Module__port` 包装仍受实际端口校验，完整的精确端口名优先于剥离包装后的候选。
2. **显式 `kind` 优先**：
   - `pin` 优先查单元引脚，`port` 优先查模块端口。为兼容将边界端口记为引脚、或在父模块报告中将子模块引脚记为端口的输入，首选类型未找到候选时可尝试另一类。若两类均可命中，按声明的类型选择。作用域或引脚归属歧义不触发换类重试。模块包装名有歧义或超出候选预算时，仅允许指定类型的精确对象。
   - `net` 只查线网。随后将其时序关联到驱动端，不计作类型回退。
3. **缺省 `kind` 时的图实体校验优先级**：
   - **步骤 1（尝试匹配存在实例的单元引脚 `pin`）**：当候选路径包含 `/` 时，以最后一个 `/` 切分为 `<instanceCandidate>` 与 `<pinCandidate>`，按归一化标识符及层次路径最长后缀查找真实实例。已解析的本地子模块若具有非空、方向完整且无解析诊断的接口，核对声明名，保留已声明但未连接的引脚及总线位、切片。对声明范围已有固定上下界的总线，同时核对位号和切片端点。参数化范围无法确定时按声明名匹配。不存在的引脚或明确越界的位号不计入最差值和徽标，继续尝试适用的端口或线网匹配。最终未匹配的记录保留在报告中，按 `undeclared-module-pin` 统计。缺少完整声明、黑盒、Provider 继续兼容按实例归类。
   - **步骤 2（匹配边界端口 `port`）**：若步骤 1 未命中任何现有 Cell 实例（或名称不含 `/`），将完整归一化名称与当前图的 `input` / `output` Port 节点直接比对（从而正确支持 `\stage/n_input` 这类含 `/` 的转义端口名）。
   - **步骤 3（匹配内部线网 `net` 并回溯 Source 驱动端）**：若仍未命中，将完整归一化名称与当前模块的 Net 集合比对。命中后：
     - 记录到 `graph.netTiming[netName]`（同时登记原始名与 `assign` 别名链根名）；
     - 沿 `assign` 连续赋值别名链向上游回溯，找到真正的非 `assign` 物理驱动源（`input` Port 或 `cell` 输出 Pin），将该 Net 的 Source 时序挂载至该驱动端（若驱动端已有显式 Pin/Port 时序记录，则显式记录优先，不覆盖）。
4. **Verilog 转义标识符（Escaped Identifier）兼容**：
   - 遵循 Verilog-2001 规范，剥离前导 `\` 与末尾空白进行归一化比对，同时保留原始显示名称；在列式文本中若 `point` 自身含空格，可使用双引号 `"..."` 包裹。
   - 层次路径中的 `\/` 表示实例名内的斜杠。例如，解码后的 point `w/cone\/block/u/Z` 指向 `w` 下名为 `cone/block` 的实例，模块内的时序点是 `u/Z`。JSON 字符串中写作 `"w/cone\\/block/u/Z"`。如果网表中同时存在 `cone → block` 两级实例，用 `w/cone/block/u/Z` 选择这条层次路径。

---

### 4.3 用 Process Log 排查缺少时序的 cell

打开底部 **Log**，将 **Phase** 设为 **Timing**，保留全部日志级别。展开 **details** 可查看以下两类记录，也可用 **Export** 导出当前过滤后的 JSONL。

- `timing.import` 记录文件名、有效记录数、作用域数和解析告警。告警示例给出字段、可用的行号或 JSON point。保留下来的有效记录会继续参与匹配。
- `timing.match` 给出当前模块、实例路径和 Single 或 Compare 侧别。`reportRecordCount` 是输入记录总数，`scopedRecordCount` 是进入当前模块匹配的条数。`excludedReasons` 和 `excludedExamples` 说明其余记录经过哪条作用域或路径规则被排除。另一模块的时序也可能正常出现在这些计数里。
- 实际跨类型匹配时，`kindFallbacks.pinToPort` 和 `kindFallbacks.portToPin` 分别统计按端口和按引脚接收的兼容记录数。同一目标的多次采样分别计数。`examples` 最多保留 4 条样本，列出报告点、声明的 `kind` 和实际的 `actualKind`。未匹配或因歧义被舍弃的记录不计入。
- `timing.ambiguous-module-name` 表示包装名或包装切分存在多个候选；`timing.module-name-budget` 表示名称候选达到上限。作用域过滤计入 `excludedReasons`，已进入作用域但名称无法消歧的记录计入 `nameCandidateIssues` 与 `unmatchedExamples`。两者均为可恢复的 Warning，其他可确定记录继续匹配。
- `candidateMatchedRecordCount` 统计找到候选对象的记录。`matchedRecordCount` 只计入能确定最终对象的记录，同一引脚的多次采样均计入。`unmatchedRecordCount` 是作用域内其余记录。`unmatchedExamples` 展示找不到对象时尝试的名称。`unresolvedPins` 给出候选引脚因路径歧义或优先采用精确路径而落选的条数与示例。多个模块实例同时命中时可查看 `occurrenceExamples`。
- `annotatedCellCount / cellCount` 是模块内实际覆盖的 cell 比例。若作用域内每条记录都已确定对象，但仍有 cell 缺时序，日志显示 `timing.partial-coverage`，级别为 Info。只给端口或少量关键引脚的报告也可能产生这个结果。
- 选中任意缺时序的 cell，打开 Inspector 的 **Timing** 页，可查看模块实例选择结果，以及与该实例名相符的解析告警、被过滤的 point 或候选路径冲突。另一作用域中的同名记录只提供回查线索。每种原因显示计数和一个文件位置。选 **Log cell timing details** 可把当前 cell 的详情写入 Process Log 并随 JSONL 导出。
- 每类示例最多四项，长标识符保留首尾。表格记录可按文件名和行号回查，JSON 记录可按文件名和 point 回查。`cellsWithoutTiming` 是当前完整模块图中缺少时序的 cell 示例；覆盖率也按完整模块统计。

例如，网表顶层为 `ReportTop` 时，若日志里出现 `root-path-mismatch`，可对照示例中的 `scope`、`point` 和 `expectedPrefix`。若原因是 `other-named-scope`，说明当前模块已选中一个具名作用域，示例中的记录来自另一个具名作用域。

同一实例可以有不同的报告路径。例如顶层的 `m/k/u1/Z` 和中间模块 `Mid` 下的 `k/u1/A` 可以分别描述同一颗 `u1` 的两个引脚。匹配器沿网表中的实例链核实这两个作用域，在能确定唯一实例或已打开具体实例时合并它们。如果多个实际实例都有命中且尚未选定实例，日志会列出实例路径供选择。

如果两个顶层都有实例 `k`，未声明作用域的 `k/u1/A` 会被标记为 `ambiguous-root-path`。可在报告中写出顶层路径或从层级树打开具体实例。选定后，模块内的短路径和属于该实例的完整路径可共同提供引脚时序。

## 5. 内部 Timing IR 目标结构（供代码重构对接）

为兼容工作区缓存签名序列化（`createWorkspaceArtifactKey` 要求状态对象为无环纯数据结构，避免冗余深拷贝）以及现有的 CLI/导入统计契约（`recordCount` / `instanceCount`），`src/timing/timingParser.js` 的输出统一收敛为如下纯对象结构：

```text
TimingDataset
  version: "1.0"
  format: "tabular" | "json"
  module: string | null                  # 默认/首个目标模块名（单模块文件时使用）
  stage: "pre_map" | "post_map" | "post_layout"
  unit: "ns" | "ps"
  records: TimingPointRecord[]           # 扁平化总记录数组
  paths: TimingPathRecord[]              # 保留有序途经点的 STA 关键路径
  scopes: Record<string, TimingPointRecord[]> # 按模块名分组，无模块的键为空串，__default__ 是正常模块名
  recordCount: number                    # 有效时序点记录总数（供导入器与 CLI 校验）
  pathCount: number                      # 有效 STA 关键路径数量
  instanceCount: number                  # 涉及的独立对象/实例估算数（供状态栏摘要展示）
  diagnostics: Diagnostic[]

TimingPointRecord
  point: string                          # 原始标识名
  module: string | null                  # 所属 @module 作用域（未指定则为 null）
  kind: "port" | "pin" | "net" | null    # 显式指定的类型（未指定则为 null，留待图消歧）
  at: number | null
  rt: number | null
  slack: number | null
  slackDerived: boolean                  # slack 是否由 rt - at 自动推导
  delay: number | null                   # 详细模式可选
  slew: number | null                    # 详细模式可选
  edge: "r" | "f" | null                 # 详细模式可选
  line: number | null                    # 源文件行号（供诊断定位）

TimingPathRecord
  id: string
  label: string
  rootModuleName: string | null
  starts: string[]
  through: string[]                      # 必须按顺序经过的端点
  ends: string[]
  slack: number | null
  fileName?: string                      # 供导入后诊断定位
```
