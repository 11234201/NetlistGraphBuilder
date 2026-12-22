# 架构设计

本文记录项目现行架构实现与工程约束。面向多领域与 AIG 扩展的目标边界、数据契约及迁移决策见 [可扩展工作台架构](architecture_evolution.md)，具体实施顺序与验收进度见 [阶段 7](STAGE_7_PLAN.md)。目前阶段 7 的模块化单体基线已经全面落地；下文同时记录现行实现架构与具有明确移除条件的向后兼容边界。

## SSH 远程命令与页面状态

Node、Linux ELF 和 Python 读取同一份版本化命令目录，Windows EXE 使用随包 Python 实现。目录声明动词、参数数量、选项、适用模式、Compare 侧及输入输出。宿主处理服务生命周期、页选择、服务器文件和请求回执；每个浏览器页面通过自己的连接执行图操作。Tcl 以独立客户端接入，参数和回执使用 UTF-8。[命令契约](../src/contracts/workbench_commands.json)

托管 Shell 可通过已认证的回环 HTTP 提交原子导航并订阅 page、job、selection、revision 事件。未配对时可暂存一个有期限和大小限制的导航意图。页面提交后由 [remote_context_sync.js](../src/app/remote_context_sync.js) 合并上报上下文。只允许契约标注的完整导航使用当前版本，增量操作继续校验旧版本。取代操作按页面和侧别隔离，通过独立取消通道中止旧任务。正常长轮询完成后立即继续，传输故障时退避。

按需 Provider 从顶层目录启动，先按规范对象请求局部图，显式概览与 Whole 才读取不同粒度的模块图。缓存按设计、版本、根、实例路径和粒度隔离。全局搜索分页和忙态由能力协商决定。详见 [Live Provider 契约](design/live_data_provider_contract_v1.md) 和 [Shell 接入指南](guide/11-shell-bidirectional-workflow.md)。

Node 启动器按 `BIND_HOST` 选择回环监听。默认只绑定 `127.0.0.1`，`::1` 只绑定 IPv6 回环，`::` 在同一端口分别绑定 `::1` 和 `::ffff:127.0.0.1`，禁止通配监听。双回环共享请求处理、会话和关闭流程，两端均成功后才发布 `ready`，任一端失败即释放已绑定的端口。两种 IPv6 模式的 `ready` 和状态文件均以 `::1` 为主地址，URL 使用 `[::1]` 和实际端口。

Node 启动器正常退出时拒绝新命令，通过已认证的两路 `poll` 返回 `stopping: true`，最多等候 400 ms 接收页面的 `leave`。页面先释放活动、选中事件和 Provider 订阅，再确认离开。未收到停止通知的传输异常仍按 `workbench.transport` 记录原错误。

服务器文件选择器默认使用启动服务的用户权限访问文件系统，初始位置和相对导入路径基于启动目录。导航根（POSIX `/`、Windows 盘符或当前 UNC 共享根）与初始目录分别保存；导航列表不构成默认访问白名单。显式传入 `--browse-root` 时才将浏览器访问限制在这些目录内，初始位置为第一个根。真实路径检查、系统权限、私有会话文件及日志保护仍生效；终端命令的调用目录规则不变。

配对时协商独立的取消通道，以便长时间运行的页面命令可以被打断。普通命令依次领取，获准执行前核对文档版本。模块、层次 occurrence、Compare 配对或活动侧、当前 AIG 等上下文的变化会推进版本。成功完成页面操作后发送回执，服务器导出则等宿主写入成功。重试同一请求可读取既有回执。原异常由拥有该操作的边界记录，页面把请求号、页及相应文档作用域关联到同一条日志。[页面执行与回执](../src/app/remote_workbench.js) · [宿主协议测试](../tests/e2e/remote_workbench_protocol.mjs)

[远程活动](../src/app/remote_activity.js)按页面和请求号登记命令启动的活动。跨异步边界的后续步骤显式恢复命令归属，避免把用户随后发起的操作算进同一请求。页面的 `Remote:` 活动条和中断通道的 `activity cancel <requestId>` 共用活动的中止信号。中断回执说明是否命中，命中后原命令以 `cancelled` 结算，随后队列可继续执行。

文件导入按来源分流。浏览器本地选择、拖放和粘贴在页面或其 Worker 中解析，导入无需上传文件。服务器文件和 CLI 内联输入在宿主侧解析，Node 使用 Worker，Linux 单文件调用内嵌运行时，Python 与 Windows 使用 `ngb-file-ir/2` 子进程。共享的[文本解析入口](../native/file_ir/parse_text.js)与 Liberty 流式提取器输出结构化结果，浏览器负责校验、不可变合并、配对绑定、推断、布局和渲染。

页面配对时协商 `fileIr:1`，宿主确认 `fileInput:"ir-v1"`。`inputs` 交付与请求、页面、连接绑定的描述符或单项错误，获准后 `input-ir` 返回进度或[有序结果帧](../src/foundation/file_ir_frames.js)。单帧最多 256 KiB，单次结果最多 8192 帧、256 MiB。身份、顺序、内容或预算校验失败即停止，不回退到正文传输。普通文件每份最多 16 MiB，批次合计 24 MiB。Liberty 的源文件和解压后数据各限 16 GiB。

启动参数中的文件在 `ready` 前解析。无凭据的页面只访问 `/__ngb_startup_target__.json`，以免旧服务在探测时返回文件原文。遇到不支持该路径的旧服务时，页面提示重启。带文件启动时，该路径和兼容旧页面的 `/__ngb_startup__.json` 都只返回版本标记。`startup-open` 需要独立的限时凭据，`startup-ir` 读取启动快照，`startup-close` 释放读取上下文。普通会话重载通过[原页新连接](../src/app/remote_connection.js)调用 `restore-open`、`restore-ir`、`restore-close`。`serverRef` 只标识来源，宿主仍须重新检查浏览范围、路径和文件身份，页面再核对内容指纹。

## 产品范围决策（2026-09-14）

结构分组折叠（Group collapse/expand）已从产品路线中正式移除。后续功能开发、性能优化、映射网表（mapped cases）基线回归与产品验收均不再以折叠图为目标，也不再新增折叠交互或专用折叠路由逻辑；大规模网表统一沿完整图（Whole）、搜索优先（Search-first）或局部聚焦（Focused）路径处理。现有的 `collapseLargeGroups`、`expandedGroupIds` 字段及历史解析逻辑仅作为旧版 Session / Golden 存档的向后兼容边界保留，除非另有明确的移除任务获批。

## 分层原则

项目采用严格的单向数据流分层架构，避免 UI 交互、语法解析与几何布局逻辑相互耦合：

```text
parser -> netlist IR -> inference -> graph extraction -> layout -> render -> UI
```

每一层仅依赖其左侧生成的稳定数据结构；除 `parser` 层外，后续任何层均不得直接读取或解析 Verilog 原文。

公共图形工作台将上述 Netlist 数据流封装在清晰的多领域契约边界之内：
- `contracts/`：定义统一的 `ObjectRef`、领域接口与视图查询契约。
- `application/`：管理 `Document`、`ViewSession`、命令总线（Command Bus）与异步任务协调（Job Coordinator）。
- `domains/netlist/`：负责 Netlist 领域语义分析、视图投影及领域专属用例。
- `diagram/` 与 `render/`：仅消费领域中性的显示图（Diagram）与渲染场景（Scene）。
- `bootstrap/`：负责静态注册并组装具体领域实现。

公共 `application`、`layout` 与 `render` 层严禁反向读取 Netlist 或 AIG 的领域私有字段；这一单向依赖方向由静态架构门禁测试强制守护。

## 模块边界与静态依赖门禁

开发门禁通过 `tools/module_graph.mjs` 扫描 `src/` 下全部嵌套目录以构建完整的运行时模块依赖图，并借助离线 Acorn AST 精确识别静态 `import`、重导出（re-export）、字面量动态 `import()` 以及 `Worker` / 模块 URL。每条依赖边均记录来源文件、行号与引用类型；所有相对路径引用必须精确解析到真实源码模块，任何无法静态解析的不透明请求都会直接报错。

页面和 Worker 由同一离线静态服务提供，浏览器直接加载源码，无需构建或外部 CDN。Worker 入口必须是 `src/` 内的静态路径，模块相对入口使用 `new URL("./…", import.meta.url)`。Graphviz 由 `platform/graphviz_vendor.js` 导入固定 ES 模块，ELK 由 `platform/elk_worker.js` 在经典 Worker 中通过 `importScripts` 加载固定的本地 UMD 文件。静态门禁逐项核对调用文件、导入形式及路径，校验 ELK 文件存在且非空，将其作为叶节点记录，不解析大型脚本正文。两份资源及许可随包分发。

`npm run test:architecture` 与常规单元测试会按各层允许的依赖白名单校验全部依赖边，并对完整模块图执行深度优先搜索（DFS）环路检测，一旦发现违规或循环依赖即输出具体的引用路径链（代码注释、普通字符串或正则表达式中的伪 import 不会产生误报）。Acorn 解析器仅作为开发期门禁工具依赖，不进入运行时或离线发布包（其来源、许可证与说明见 `tools/vendor/acorn/README.md`）。

---

### 1. `src/parser/`

负责将结构化 Verilog（Structural Verilog）文本解析为原始语法结构信息。

**核心职责**：
- 分词前由 `verilog_conditionals.js` 按单个源文件内已定义的宏名选择条件分支。指令和未选中的文本只替换为空白，保留行列号。各文件的宏表独立，不展开宏值，不读取外部文件。
- 剥离单行与块注释。
- 规范化处理转义标识符（escaped identifier）。
- 解析 `module`、`port`、线网声明（net declaration）、`assign` 连续赋值、单元实例化（cell instance）及位选择/拼接表达式。
- 保留源码行列范围（source span），便于精确定位语法错误。
- `reg`、`logic`、`supply0/supply1` 声明保留类型、范围和 signed；端口的变量/线网类型另存 `storageKind`，不覆盖 `declaredKind=port`。初始化仅诊断，不解释为复位；数组及多维 packed 声明标记 `unsupportedDeclaration`。`always_parser.js` 保存受限过程的 `AlwaysBlock` 语法树（敏感列表、block/if/case/assign、完整 span），不推断时钟、复位或硬件。损坏语法标为 `syntaxStatus=partial`；不支持的过程与超预算块平衡跳过，不能污染后续实例和模块。

**职责边界（不负责）**：
- 不推断逻辑门类型（gate kind）。
- 不推断引脚方向（pin direction）。
- 不消除 `assign` 别名，也不决定图形如何排布或绘制。

---

### 2. `src/netlist/`

负责维护稳定的 Netlist 中间表示（IR）与基础图提取结构。

`graph.js` 在收集第二个驱动端点时登记网络。生成显式边前，[多驱动预算](../src/netlist/multi_driver_budget.js)只对这些网络统计每个节点、引脚的重复次数，扣除同节点同引脚的自连接。单驱动网络和已由紧凑区间投影处理的连接不计入此预算。每张图最多展开 262,144 条多驱动边。按每条边约 256 字节估算，这部分占用约 64 MiB，实际开销随名称长度和运行时变化。预算内保持端点的顺序与重数，`net-multiple-drivers` 同时给出驱动数、负载数和边数。超限时 `netlist.multi-driver-edge-limit` 携带总需求和最大贡献网的端点数，工作区保留已提交视图，不重试布局引擎。

**核心数据结构**：

```text
Design
  modules: Module[]

Module
  name
  ports
  nets
  cells
  assigns
  alwaysBlocks  # 纯语法过程记录，旧输入可为空

Port
  name
  direction: input | output | inout | unknown

Net
  name
  declaredKind: port | wire | reg | logic | supply0 | supply1 | implicit | literal

Cell
  type
  instance
  pins: PinConnection[]

PinConnection
  pin
  net
  connection?    # concat {kind, items}; unsupported expressions retain text
```

- **结构化连接**：`connection` 保留有序的引用、选择、拼接、复制和常量结构。单线网连接继续提供 `net` / `netDisplayName` 兼容字段。引用保留 canonical 与显示名称，转义标量和真正的向量位拥有独立身份。复杂表达式保留原文、语法树和源位置。
- **统一序列解析**：`createModuleConnectionResolver` 按声明方向、signed 属性和实例参数将连接解析为紧凑段。视图预算限制隐式展开，整总线、常量、重复和 alias 仍保留范围或位置映射。层次实例与图构建共享序列解析，源 Netlist IR 保持只读。
- **连接区间查询**：派生图的 `signalConnections` 描述驱动、负载、alias、接线、区间冲突与诊断。Inspector、Show Path 和时序查询使用同一份连接事实。详细拼接端点的 `A{ordinal}` 对应连接位置，实际信号下标来自区间映射。
- **Inspector 属性**　图保留按声明身份索引的线网和端口注释。分析层的 `inspection_attributes.js` 在逻辑区间和已折叠别名上求交，合成接点只使用已证明的来源。推断模型的 `definitionRows` 和 `definitionPresentation` 保持完整，界面复用概览，展开时只渲染 `definitionAdditional` 的补充行。应用层按本侧来源校验选区，拥有查询失败和恢复日志。UI 的列表锚点与展开状态仅保留在当前 Inspector 或 Navigator 实例中，不进入 Session、Golden 或工作图。
- **总线身份**由 [bus_terminal_ranges.js](../src/domains/netlist/bus_terminal_ranges.js) 在投影时依据实参、引脚位置和折叠结果恢复。[bus_signal_identity.js](../src/domains/netlist/bus_signal_identity.js) 分开保留选中线段、可查询范围、复制值和分段来源。当前侧显示图提供邻接关系，逻辑图提供驱动与声明。[folded_attribute_coverage.js](../src/analysis/folded_attribute_coverage.js) 仅沿已折叠的等宽对应段追踪注释，局部损坏保留可证明的结果。
- **连接展示**由 [connection_inspection.js](../src/domains/netlist/connection_inspection.js) 生成。UI 与远程只读检查共用身份，精确连接与来源独立浏览，命令保留分组分页。[signal_edge_lookup.js](../src/domains/netlist/signal_edge_lookup.js) 按图建立定位索引，顺着已折叠的赋值查找下游成员。写操作只接受原有物理对象。索引和远程投影回执只在对应图有效，不写入存档。
- **总线显示投影**：Split 按源位或不重叠区间分配显示 pin，共用该源片段的负载从同一 pin 分支。重叠切片在预算内恢复原逐位边，宽负载经 Join 接回目标。`netlist_split_slots.js` 在测量前根据完整图核对负载。全模块空闲位保留抽头，长连续段按范围显示。Focused 中只有视图外负载的位仅供 Inspector 查询，不占画布空间。位号取已证实的源端映射，无法证明时标为端口槽位。预算不足或证据不全时给出有界投影诊断，并在当前工作区提交后写入 Process Log。Join 的目标位置和完整逻辑连接仍由源图决定。
- **受限 RTL 过程**：`always_graph.js` 在共享连接解析器之后、`expression_graph.js` 之前生成派生寄存器及数据表达式；普通图与层次模板消费相同降级结果。源 `alwaysBlocks`、声明和实例不改写。语法损坏、类型或控制证据不足、超预算时返回有界诊断；无法证明的异步复位不得改画为同步数据 MUX。派生时序单元复用 expression ObjectRef，并保存 RTL 来源、源码范围及有证据的时钟/控制属性，缓存纳入独立的过程语义版本。

---

### 3. `src/infer/`

负责可选 Liberty 模型与无库启发式语义推断。

**核心职责**：
- 根据 `cell type` 推断逻辑门类别（`gate kind`）。
- 根据 `pin name` 推断引脚方向（`input` / `output` / `inout`）。
- 提供 `assign` 别名折叠建议。
- 标记每个推断结果的来源（`library` / `builtin` / `rule` / `fallback` / `unknown` / `user-config`）。

已验证库的精确类型、接口和逐输出依赖由 `src/infer/builtin_cells.js` 与生成的 `builtin_cell_catalog_data.js` 提供；未命中目录时由既有 `defaultCellRules.js` 统一执行门核心兜底，支持任意前后缀，包括无分隔符的中间核心。较长复合核心优先，不同门核心冲突或接口不相容时保守返回 blackbox。AO/OA/AOI/OAI、FA/HA 使用独立 gate kind，ADD、EQ、LOGIC_NOT 保留描述类别而不冒充基础门。结果携带原始类型、命中位置、接口证据及语义可信度；显示核心是派生字段，不改变 canonical 身份。内置查询在不改写生成目录的前提下派生明确类型，保留原始接口、来源和逐输出依赖；已知复杂、多输出、常量、锁存器、时钟门、三态、物理及宏单元不再复用 blackbox 类型。目录只含最小事实，不携带原始函数、时序或功耗表；来源、去重和冲突记录见 [库盘点](research/cell_library_inventory.md)。用户自定义单元配置由 `src/infer/cellConfig.js` 管理并支持 JSON 导入导出。

`cell_semantics.js` 按模块、显式单元配置、Liberty、适用的内置库、精确算子定义和通用命名的顺序选择实例候选。普通图与层次模板经 `graph_operator_profiles.js` 提供实参及参数环境。表达式降解前仅查询有效方向，降解后一次生成门类、端口角色、验证状态及诊断。`operator_profiles.js` 使用共享候选验证各族接口。只在显式配置时匹配命名空间，普通包装前缀不证明上游来源。已验证的 GTECH、RTLIL 或上游约定保留精确来源，普通 MUX 保留门级来源。

`cell_dependency_model.js` 依据已解析接口在展示覆盖前确定依赖模型。跨层路径按输出及位区间核对依赖。重收敛仅使用有证据的标量组合门或受支持的 RTLIL 模型。仅凭命名片段、未验证接口和打包 PMUX 不产生重收敛许可。Inspector 与 Compare 读取原始分类，Debug 外形改动不改变分析结果。

`expression_semantics.js` 对同一语法树分析 self、evaluation、connection 三种位宽及转换。图构建和层次模板共享 `expression_graph.js` 的降解，仅真正运算产生逻辑节点，cast、resize 和接线保留结构映射。全图和层次模板缓存区分门名与算子规则版本、生效配置、库、方向覆盖、位展开上限和兼容模式。参数化实例在对应 occurrence 下求值。

`yosys_operator_profiles.js` 提供列举的 RTLIL 精确接口；参数求值留在 Netlist 常量环境，推断只校验纯数据事实。显示接口验证与 `analysisSemantics` 分开：已验证单输出组合子集进入本层重收敛图，顺序单元和未验证接口保持边界；不通过未知类型名称猜测内部依赖。

RTLIL `$dff`、`$adff` 和 `$adffe` 均校验位宽与时钟极性，后两种另需异步复位证据，`$adffe` 还须验证使能引脚及极性。映射后 `$_MUX_`、`$_ANDNOT_` 和 `$_ORNOT_` 由 `builtin_cells.js` 按完整的标量引脚接口识别。MUX 的 S 保留选择角色，两个带反相输入的门使用复合逻辑显示并保留 A、B 到 Y 的依赖。

---

### 4. `src/layout/`

负责将显示图模型转换为布局引擎输入，并将布局与正交布线结果规范化为统一的 `PositionedGraph`。

```text
LayoutProvider
  layout(graph, options) -> PositionedGraph | Promise<PositionedGraph>
```

**布局引擎体系**：
- **`AnchorLayered`（默认主力）**：基于 `src/layout/anchor_layered/` 的纯静态 ES 模块分层布局与边界超边正交布线引擎。基于物理锚点分层布局（AnchorLayered，原称 H08），实现逻辑端点独立与物理锚点共享。
- **`ElkLayoutProvider`（内置离线备选）** 将内部图转换为 ELK Layered 格式，再规范化为 `PositionedGraph`。显式选择或降级到 ELK 时，[浏览器运行时](../src/platform/elk_runtime.js)为每次布局创建独立 Worker，按需加载 `vendor/elkjs-0.11.1/lib/elk.bundled.js`。30 秒超时仅限制加载与初始化，开始布局后撤销计时器。完成、失败或取消均释放该 Worker。只有无 Worker 支持的页面共享旧版脚本加载，CLI 保留同步 factory。

**生产测量边界**：`contracts/measured_graph.js` 校验并保护完整尺寸、端口 ID、侧、局部坐标、源/目标连接偏移、端口 resize 策略和顺序组。方向可为 input/output/inout/unknown，未知方向保留源语义，仍必须有有限坐标及明确物理侧。`domains/netlist/measure_graph.js` 在布局前解析展示几何。AnchorLayered 和 ELK 的 `layoutMeasured` 消费该测量结果。公开 `layout(rawGraph)` 通过 `legacy_measurement.js` 适配离线调用。Anchor 通过 `native_port_ids.js` 检查真实/虚拟端口的组合 ID；冲突或多角色端口使用内部元组编码，inout/unknown 的 source/target 角色分别编码以保留连接偏移。该编码对输入顺序稳定，公开节点和端口身份仍由调用方提供。几何角色不证明逻辑驱动方向；显式 unknown pin 取其真实锚点，不能落到其它正常输入/输出引脚上。

Netlist 测量另根据单 bit 寄存器输出的同一物理向量位号、必要时的实例位号，生成互不重叠的 `orderChains`。该提示在测量契约中校验并冻结；默认的 AnchorLayered 保持同层成员的单调位序，不改变源图或手工覆盖。ELK 忽略该提示，沿用原有排序与性能特征。

测量边界只复制一次自有几何记录，并冻结尺寸、端口、连接偏移和策略；可选端口元数据及顺序组继续通过严格快照隔离。布局物化创建独立节点框架并复用只读局部端口，resize 必须先复制端口再调整，raw API 仍返回兼容投影。只读 Map/Set 的代理封装由 `foundation/readonly_collection.js` 共享，调用方必须私有持有 backing collection 并保护条目，禁止发布可写 backing 引用。 代理只为显式读取方法绑定 backing，未知函数调用一律拒绝，未知 getter 的 receiver 保持为代理；因此浏览器新增的集合写方法不能绕过命令和修订号。

Netlist 测量以既有规范化 `cellSpacing` 为 input/output 声明可选的 `nodeSpacing.vertical`。仅相邻节点都声明紧凑间距时取两者最大值；混排普通 cell、缺省中立图和 raw 兼容路径保持原间距。Anchor 的对齐、压紧与校验共用该规则；ELK 使用 individual spacing 表达。此元数据不参与 Anchor P3 排序随机种子，仍计入完整输入摘要。

**当前实现与协作边界**：
- `src/layout/layoutProvider.js` 维护布局引擎注册表并拒绝显式未知 ID。`providerDefaults.js` 提供默认 ID 与本次请求的单次降级目标。`sessionState.js` 单独迁移持久化的旧首选项。
- `layout(graph, options)` 支持同步返回 `PositionedGraph` 或异步返回 `Promise`；应用编排层统一通过修订号（revision）校验并仅提交最新请求，过期的异步结果绝不会覆盖当前最新视图状态。
- `src/app/compareWorkspace.js` 负责组合双模块对比（Compare）的图提取、别名规范化、逻辑锥裁剪、布局调用与统计计算，不直接持有 DOM 或全局应用状态。
- `src/layout/positionedRouting.js` 在自动布局生成的 `PositionedGraph` 之上叠加手动节点位置与尺寸覆盖（overrides），并重新计算引脚坐标、图边界与带障碍物避让的正交（Manhattan）导线路径。覆盖使用绝对 signed 世界坐标，不因跨过原点而整体重基底；未受影响组件的节点、导线和标签保持原坐标。Debug Adjust 拖拽直接复用缓存的自动布局结果，不会重复运行自动布局引擎。
- `src/render/progressiveSvgRenderer.js` 仅负责将渲染计划（render plan）按帧分批提交至 DOM，不参与任何几何布局或图拓扑分析。
- Netlist 展示边界按实际 provider 解析交叉策略。AnchorLayered/ELK 的完整物理树及连通分量各自完整的实测森林使用连接点。旧图或连接归属不完整、有歧义的几何使用跨线桥。异网导线按连接点半径裁剪可见 stroke，连续点击路径保持可用。`render/junction_point_index.js` 提供二维静态范围查询，`render/wire_junction_display.js` 惰性产生显示路径。Scene 将同一策略传递给同步与渐进 renderer。
- 保留的 SVG 跨线桥检测使用共享线段空间索引，严禁退化为全图两两扫描。交互预览可省略装饰，完成态按领域策略恢复全部几何路径、连接点/跨线桥、文本标签与点击热区。
- `src/analysis/fanoutHub.js` 提供布局前的纯函数派生显示图变换。Hub 保持旧布局 ID，另以驱动节点与布线组派生稳定 `ref.localId`，并继承来源 occurrence；ObjectRef 与 Compare 查询使用该身份区分同网多驱动，Single 从显示图投影选区。共享导航边界在投影消失时清除选区，避免布局 ID 被其它 hub 复用后误选。已退役的分组折叠仅在旧会话和 Layout Golden 解码边界保留字段兼容。
- `src/app/sessionState.js` 为同一标签页生成 `sessionStorage` 快照。含 `sourceFiles` 的会话使用 v3，保留有序的本地 `{name,text}` 或服务器 `{name,identity,serverRef}`。解析模型、文件路径和读取令牌不进入来源记录。多文件身份由各输入的名称、长度和指纹按顺序组合。
- `src/persistence/session_view_storage.js` 在本地文本总长达到 65,536 个 UTF-16 码元时分离存储视图。新源一次写入基础快照，后续同源视图仅写 `netlistGraphBuilder.session.view.v2` 或 `.v3`，与同版本基础记录通过 `sessionBaseId` 关联。视图损坏时退回基础快照并记录 `session.view-invalid`。确定超额后，仅当前文档修订暂停自动尝试，显式重试和离页保存仍可执行。
- `src/app/netlist_startup.js` 区分首次打开示例与恢复已保存来源。遇到服务器文件时先核验各项来源及组合身份，再载入设计。模块名失效时保留解析结果供用户重选，从干净的模块视图开始。恢复失败或拒绝恢复不会用示例覆盖原存档。
- 网表 Session 的可选 `selectedObjectRef` 保存 Single 的逻辑选区。自动保存和离开页面共用快照入口。`session_view_restore.js` 在画布安装后校验来源指纹、文档、模块、实例路径和实际对象，再通过现有选区命令同步高亮和 Inspector。恢复沿用已有相机，不追加视图历史。失效引用记录 `session.selection-unavailable` 警告，其余内容继续恢复。
- `src/app/session_compare_pair.js` 在普通本地 Compare 已提交时生成可选 `comparePair`（版本 1，仅来源指纹和两侧模块、根模块与规范路径）。恢复到 Single 后核对文档、指纹和两侧目标，仅向同一文档提供显式恢复入口。点击后复用 Compare 候选视图提交流程。失效配对记录 `session.compare-pair-unavailable`。Live、固定快照和已有 `comparePathView` 不走此分支。用户 Timing 报告不写入会话，内置示例使用用户报告时保存 `timingDisabled` 防止刷新后重新合成示例时序。
- Golden 与会话共用 `src/app/archived_occurrence.js` 校验根模块和逐段规范实例路径，沿用层次解析的来源与深度规则，独立于导航树节点截断。Golden v5 显式标记 Search-first 时允许保存空几何。纯索引占位图不能单独导出 SVG。
- 本地 Hierarchy 按不可变模块集合复用有界目录。一次构树只为每个定义解析一次子模块引用，按实例生成路径与循环标记。筛选在当前目录原位更新可见性，保留焦点和滚动位置。文档或修订更换后清除旧行。Live 目录只筛已读分支，异步结果须复核来源和请求代次。
- `src/persistence/session_storage.js` 在保存失败时尽量写入轻量标记，保留之前可用的快照。带标记的副本不会自动恢复，常规网表启动时由用户明确选择是否打开。只有失败标记时提示重开原文件，记录 `session.no-saved-copy`。后续保存成功才解除标记。若浏览器禁止写入标记，当前页会持续提示误恢复风险。

#### AnchorLayered 产品路径（2026-10-15）

- **默认注册与自动降级**：`native-layered` 使用 `anchor_layout_provider.js` 的 `AnchorLayered` 配置。新会话、无参数注册表查询和 EDA 启动均默认采用 AnchorLayered。失败时本次操作最多尝试一次 ELK，随后提交结果或最终错误。取消使操作立即结束，降级引擎仅用于当次操作。持久化首选项 v2 将旧 Simple 和非法值迁移到 AnchorLayered，显式请求通过注册表校验。历史 Simple 证据保存在[冻结记录](plans/simple_layout_freeze_baseline.md)。
- **AnchorLayered 执行位置** 由 [native_layout_execution.js](../src/layout/native_layout_execution.js)选择。工作区 Worker 内直接执行布局并转发阶段和连通分量进度。浏览器单独调用异步 Provider 时，每个请求独占 `native_layout_worker.js`，结束或取消即销毁。无 Worker、指定 `yieldControl` 或使用相位钩子的调用在进程内执行。离线直接入口为 `src/layout/anchor_layered/anchor.js`，保留 `h08.js` 兼容入口。
- **旧版代码归档隔离**：原 `src/layout/native_layered/` 下的 22 个早期文件及专属测试已从工作树清理，历史版本见 [追溯说明](../tests/reference/retired_native_layered/README.md)。旧实现不进入生产依赖或 Windows 发布包，统一架构测试继续禁止其重新进入运行时。AnchorLayered 的版本化 profile、支持范围与适配契约详见 [静态包说明](design/elk_anchor_package.md)。

#### Native Layered 早期规划基线（历史背景留存，2026-09-20）

以下保留早期独立分层引擎规划阶段的隔离约束作为架构演进背景（完整历史路线见 [`docs/plans/native_layered_development.md`](plans/native_layered_development.md)，Simple 冻结基线见 [`docs/plans/simple_layout_freeze_baseline.md`](plans/simple_layout_freeze_baseline.md)）：

- `SimpleLayeredLayoutProvider` 的输出、默认策略与内部流水线保持冻结；新分层引擎不得导入 `simpleLayered.js`、`simplePlacementPipeline.js`、`simpleLayering.js`、`simpleRoutingPlan.js`、`simpleOrthogonalRouter.js` 或 `simpleRouteCandidates.js`。
- 两个引擎仅共享顶层 provider 契约、节点几何测量、正交硬约束、几何校验器（validator）、物理线网规范化、标签排布、空间索引、渲染器及工作区/任务协调边界。
- 虚拟节点（dummy）、反转边（reversed edge）、对齐块（alignment block）与通道需求等中间结构仅存在于布局引擎内部模型中，绝不泄漏至 Netlist IR 或 UI 节点图。

#### 布局策略与各子模块职责边界（Layout Policy & Modules）

- `src/layout/layoutPolicy.js`：拥有 Netlist 命名布局策略（如 `schematic-readable-v1`），在入口按白名单归一化 `spacing.cellSpacing`、`cellPinPitch`、`margin` 与 `topPadding`，下游直接消费统一范围和默认值。新工作区默认 `topPadding=0`；该字段仅保留兼容用途，不增加设置控件。旧 Session v1/v2、Golden v1～v5 在 Netlist 导入边界调用 `normalizeLegacyNetlistLayoutPolicy`：缺 policy、缺 padding 或非法非有限值回落旧默认 `160`，显式值继续按旧 `Number` 转换及 `0～800` 范围归一化，含明确的 `0`、数字字符串、null/空串转 `0`。公共 ViewSession、通用 codec 与 AIG 自有策略不应用此迁移。AnchorLayered 的算法策略由独立的 `nativeLayered.policy` 边界拥有。已无算法消费者的 14 项旧 spacing、全部 11 项 features 和 8 项 layering，以及已退役的 `wireLanePitch`，在旧 Session/Golden 输入时忽略，不再进入现行 Netlist 策略或新 Session 快照。共享测量、Focused 顺序组、增量路由与覆盖恢复继续独立使用。
- `src/app/netlist_workspace_policy.js`：在明确的 Netlist 导入意图下选择工作区策略。非存档、非实际 append 的新设计替换只把 `topPadding` 归零，保留 cellSpacing 等有效偏好；实际追加文件/Compare merge、同文档模块切换、Focused、Compare 和 Reset 保留当前 p。`loadDesign` 的第四参数 `archiveRestore` 区分真实 Session 恢复与普通启动导航提示，第三参数仅含 `{moduleName}` 不代表存档。策略在解析及目标模块验证、请求当前性检查通过后才应用；失败或提交前取消不清除旧文档策略。自动产物身份继续依赖实际 layoutPolicy，不新增坐标 profile 或 camera 缓存字段。
- `src/layout/nodeGeometry.js`：负责节点尺寸测量、引脚排布、连接点与全图外框边界计算。`foundation/world_bounds.js` 统一有限的有符号矩形 `{x,y,width,height}`，跨度非负并检查 right/bottom 溢出；显式 `PositionedGraph.bounds` 优先，旧 width/height-only 输入继续解释为零原点 extent。自动工作区和覆盖后的图按实际节点、逻辑导线、物理线树及标签收集紧包络，`width/height` 投影为该矩形的跨度，不充当绝对 right/bottom。validator 使用同一矩形；非法显式 bounds 不能静默退回旧 extent。
- `legacyViewportBounds` 与必要的 `legacyViewportTranslation` 仅描述旧 camera 所见的零原点 extent 与虚拟重基底，不平移当前世界几何，也不参与候选路由评分或排序。显式几何平移 helper 与 provider 自身的坐标规范化继续保留。工作区仍按实际 `topPadding` 平移节点/导线；新工作区 p 为 `0`，旧 p（含 `160/800`）继续生效。已保存的绝对覆盖不再叠加一次 p；旧 camera 的参考范围按该工作区的实际 p 重建。
- `src/layout/nodeOverrides.js`：作为手工节点位置与尺寸覆盖（overrides）的唯一归一化入口，负责集合形态转换、数值合法性校验与尺寸上下限约束。位置接受有限正/负值、0 和 -0，保留输入精度；数字字符串只在输入边界转换，null、空串、布尔及非有限值拒绝。UI 与远程入口共享位置 normalizer，算法内部不再增加象限 clamp。
- `src/layout/layered/focusedTreeBlocks.js`：只构造 Focused fanin 的拓扑成员分组，保留独占分支与共享节点的归属，由 `legacy_measurement.js` 写入测量契约的 `orderGroups`；不分配或修改节点坐标。已无运行时消费者的 balanced placement、membership-block placement、recursive tree placement 及其专属 `nodePlacementShared.js` 辅助模块已删除；共享测量、几何和路由继续由各自边界拥有。
- `tools/layout_diagnostics/branch_placement_metrics.mjs` 与 `focused_tree_metrics.mjs`：开发工具侧的受控 sink 间距、分支碎片、父子中心误差及层次统计，供 `compare_eq012_layouts.mjs` 和诊断测试使用。统计复用运行时的 Focused 成员分组，保持输入只读，不进入浏览器模块依赖或布局决策。
- `src/layout/layoutTopology.js`：定义稳定的边排序键与线网分组键；确保分层、布局意图分析与通道规划对输入节点/边数组的排列顺序完全不敏感（Permutation invariant）。
- `src/layout/orthogonalRouting.js`：定义引脚侧向接入、端点本体保护、线段冲突判定及路径点规范化。
- `src/layout/routeCandidateValidation.js`：对候选路径实施正交性、节点避障和端点接入检查。
- `src/layout/routeLaneCandidates.js`：负责从节点外框与已占用导线边界提取稳定的局部水平通道（Y-lane）候选。
- `src/layout/localOrthogonalRouter.js` 与 `src/layout/localRouteCandidates.js`：负责共享增量局部重布线，同时服务自动 bus Join 放置、旧存档覆盖和 Debug Adjust。按策略顺序惰性生成局部直连、障碍物边缘及外围通道候选，并复用共享打分成本选出最优无冲突正交路径。
- `src/layout/layoutValidator.js`：负责对最终生成的 `PositionedGraph` 执行权威几何审计，输出稳定的违规代码（violation codes）供测试与 Golden 门禁断言。
- `src/layout/wireLabelPlacement.js`：唯一的导线文本标签避障与可见性裁决模块；基于显式稳定的边优先级（而非数组原始顺序）执行碰撞检测。
- `src/layout/spatialIndex.js` 与 `src/layout/routeSegmentIndex.js`：提供动态线段空间索引与静态节点空间索引。索引拥有入口严格检查数字几何与派生 bucket key 的 safe-integer 精度，无法可靠枚举的精度或算术溢出抛带有界诊断的 `RangeError`（`geometry.spatial-index-invalid`）；这不是任意世界坐标上限，±1e6 仍合法。宽范围查询继续扫描已占用 bucket，不遍历巨大空白跨度。索引仅缩小候选集，最终合法性仍由精确几何谓词裁决；`routeSegmentIndex.js` 附加边归属、线段序号与方向元数据，供跨线桥、标签避障与增量重布线失效分析共用。
- `src/layout/layoutQuality.js`：将软性可读性目标量化为可对比指标（直线率、折点数、总长、绕行率、交叉数、重叠数、外围通道使用率及隐藏标签数）。
- `src/domains/netlist/layout_golden.js` 管理 Golden v5，普通保存只记录恢复所需的连接模式和投影版本、节点几何、布局策略、覆盖、视图状态与源码指纹。新 Session 与普通/诊断 Golden 均明确写出归一化后的实际 topPadding，包括 `0`，不升级容器版本；两种 Golden 均不保存 camera，加载成功后 Fit。显式 Debug 诊断导出才附带导线几何 `edges`、完整 `diff` 与 `svgSnapshot`；质量统计仅存于 `diff.quality`，基底和当前图各分析一次，不再重复顶层 `quality`，也不再生成旧 `sameLevelOrderChanges` 指标。加载继续兼容 v1～v5 及其旧诊断字段，连线按当前源图重新计算，不回放保存的导线路径。
- `src/layout/routeScoring.js` 与 `src/layout/routeSearchPolicy.js`：统一管理具名路由打分权重与有界候选搜索上限，禁止在算法内部散落魔法数字或按图规模倍增的重试循环。
- `src/layout/positionedRouting.js` 与 `src/layout/rerouteInvalidation.js`：编排手工节点覆盖、空间索引失效查询、局部重布线与标签更新。Adjust 重布线优先处理单负载线网并采用稳定拓扑键排序；未受节点移动影响的物理线网组及其已完成标签直接复用缓存。
- 自动 bus Join 共享上述 signed 位置与路由边界。负候选仍检查碰撞与完整路由校验，单次关联重布线预算保持 64 条边；候选不存在、预算不足或不可合法放置仍是正常未移动结果，不增加重试或放宽硬规则。

- 旧档有 camera、缺 frame（canonical `viewportFrame === undefined`）时，Single/Compare 在请求准备时派生临时 `legacyJoinPlacement`，自动 Join 仅跳过旧算法也会拒绝的负候选。新会话、pending Fit 的 null 和有效 frame 的新自动布局请求使用新的 signed 候选策略；显式负位置覆盖（含 Join）不受兼容候选跳过影响，Golden 的绝对几何继续独立恢复。该私有布尔值的缓存依赖只进入 positioned-auto 的 `autoIdentity` 并贯通自动/覆盖缓存路径，不进入源图或分析缓存键，不增加持久化字段、用户设置或全局状态；frame-only 提交不触发重新布局。旧 camera 的虚拟平移仍仅用于恢复屏幕映射。

派生 autoGraph 同时以可快照复制的 `legacyJoinPlacement:true` 保留其自动 Join 放置策略；frame 提交为有效值后，同一自动基底的后续覆盖仍沿用该策略，避免重放旧 consumer 覆盖时改变独立组件。`layoutWorkspace.js` 在覆盖请求未显式给 flag 时继承该标记；新自动布局按本次请求重建标记，false 请求清除 provider 夹带字段，不修改 provider/source 图。标记不写入 Session/Golden，不取代显式负位置覆盖，也不把 camera 加入缓存身份。

**硬约束与软目标的严格分离**：
- **硬约束（Hard Constraints）**：线段严格正交、沿引脚声明侧接入、严禁穿越端点或非端点单元本体、不同物理线网严禁共线重叠。硬约束集中实现于共享内核与 `layoutValidator.js` 中，所有仓库内置网表与 47 个综合映射用例均以此作为零容忍门禁。
- **软目标（Soft Objectives）**：直线优先、局部短折线优先、少折弯、少交叉、单负载紧凑、多负载预留通道。软目标由候选生成器与打分器控制，严禁通过实例名或坐标特判来修补单个测试图形（1024 级缓冲器长链同时作为 Adjust 增量重布线的性能门禁）。

---

### 5. `src/render/`

负责将领域展示层生成的结构化场景（`Scene`）渲染为交互式 SVG。

**核心职责**：
- 绘制标准矩形或约定逻辑门符号（gate symbol）、端口节点、导线路径与跨线桥、文本标签、时序徽标以及箭头标记。
- 管理选中、扇入/扇出、搜索命中与结构差异等可叠加高亮样式类（highlight classes）。
- 渲染层严格保持无领域耦合：不解析 Verilog 网表，不读取私有推断规则，也不重新计算逻辑锥或布局坐标。

Netlist 的 `netlist_symbol_strategy.js` 按原始类型、算子来源、已验证的接口与 `Gate symbols` 选择显示外形、端口侧向和记号。测量、定位布线、Adjust 和 Scene 使用同一套物理端点，普通 MUX 或 RTL 三元表达式换边时更新实际入线。表达式节点使用独立的 `expression` ObjectRef，结构路径计算仍走 cell 节点。`expression_graph.js` 保持 canonical 身份，派生匿名结果的稳定短显示名及有界子表达式文本；完整图缓存包含其独立版本。搜索使用活动工作区已有的完整图，算子及输出 net 的 Inspector 默认显示对应定义摘要和实际转换，展开后可查看完整来源、位宽、角色及诊断。

Netlist Scene 提供惰性的 `readDisplayScene()`。`DisplayScene` 冻结布局坐标与命中语义，节点符号、导线绘制数据和 SVG 使用同一套惰性图元。渐进 SVG 挂载与 SVG 导出继续使用原有分段读取接口。`SceneSpatialIndex` 按图元尺寸分级，每项只登记其中心格。可视区和点击查询按各档图元的最大半宽、半高扩展候选范围，再验证实际几何。重叠时依次考虑总线抽头、引脚、节点和导线。

Scene / DisplayScene 的 bounds 使用 `{x,y,width,height}`。`render/scene_bounds.js` 集中计算最小 640×420 呈现矩形和留白；显式原点围绕内容扩张，不强制包括世界原点。Netlist 的 `netlist_paint_bounds.js` 按同一 presentationPolicy，用共享 caption、operator text、timing 和 pin 描述补足实际绘制包络，不提前读取惰性符号或挂载 DOM；被抑制的 operatorInfo 继续走真实的普通单元展示。Canvas 对领域产生的 `textLength` / `spacingAndGlyphs` 在文本锚点处缩放，保持 SVG 拟合语义。索引的候选范围包括 paintBounds，精确命中仍检查本体或中心线；空间记录数量不随空白面积增加。SVG、Canvas Host、culling 与独立导出消费同一矩形，Show Path 报告接在真实 bottom。

---

### 6. `src/timing/`

负责可选时序报告的文本解析与图节点时序标注，严格划分为两个独立阶段：

- `src/timing/timingParser.js`：仅负责将标准列式时序文本（空格/Tab/CSV）或 JSON 时序对象规范化解析为无环纯对象时序中间记录（`TimingDataset` IR，支持多 `@module` 作用域及 `slack = rt - at` 自动推导），绝不读取图结构或 DOM。
- `src/timing/timingAnnotation.js`：负责结合当前模块图实体对 `point` 执行 Cell Pin（最长层次后缀匹配）、Port（支持含 `/` 转义名）及 Net（沿 `assign` 链回溯至 Source 驱动端）的三步校验消歧，计算最差裕量并生成节点徽标（badge）。

全页阈值使用 ns，标注时根据有效数据集单位换算一次。时序策略的空指标数组代表 None。旧 Session 若缺失非零阈值的单位且无法确认，保留原值并提示用户，暂用 0 ns。对于已缓存的静态网表，只有时序显示策略、手选徽标或位置变化时，Single 与 Compare 可以复用定位结果。新标注应用到派生图，原始自动图保持不变。报告、作用域、端口顺序和布局依赖仍参与缓存隔离。`domains/netlist/netlist_timing_badge.js` 为 SVG、Canvas 和绘制边界提供相同的文字尺寸和位置。

作用域兜底在 `timing_scopes.js` 中以已加载模块建立大小写敏感索引，只放宽报告侧有分隔符的前后缀包装；精确身份和真实实例链优先。候选与路径深度有固定预算，多个实际目标不按数组顺序任选。源文件/occurrence 与 Compare 左右侧归属保持独立；规范模块名和带转义 `/` 的身份不被去包装改写。歧义及候选预算停止由既有 Timing reporter 聚合为可导出的 warning，正常无匹配不是 error。Compare 模块推荐同样先找唯一原始精确身份，再找唯一带分隔符包装的实际模块，不再维护工程后缀词表。

---

### 7. `src/ui/`

负责浏览器 DOM 交互、手势收敛与面板渲染：

- `src/foundation/viewport.js`：统一 SVG 与 Canvas 2D 使用的 `xMidYMid meet` 投影、缩放、平移及屏幕与场景坐标换算。`getReframedViewportTransform` 在旧/新 viewBox、容器和 CSS client 锚点之间重述相机，保持世界锚点和实际 CSS 倍率，不钳制有效 raw scale；默认锚点为各自容器中心。零尺寸容器由调用者延迟处理，非法 frame 抛 `viewport.frame-invalid`，纯函数不自行写过程日志。原 UI 导入入口 `src/ui/viewport.js` 继续转发这些纯函数。自由画布的生产接入与验收状态见[执行计划](plans/signed_world_coordinates_and_canvas_plan.md)。
- `src/ui/viewport_host.js`：按画布容器提供同一套视口、选择、高亮、命中和拖拽预览接口。提交 Canvas 候选时注册新 Host，SVG 适配器保留原有渐进节点、引脚命中区域和合成预览。Single 与 Compare 通过同一接口更新视口，两侧可使用不同后端。
  `setHighlights({groups:[{groupClass,nodeIds,wireIds}]})` 接收领域已投影的物理对象与主题 CSS 类；Canvas 只查 scene 索引和绘制通用 primitive，不解释重收敛/领域语义。分组覆盖、path/counterpart 与普通 selection 独立保存，选区最后叠加；共享物理段的语义归属由领域展示层裁决。展示失败由拥有 bridge 记录原异常并保留分析与工作区。
- `src/ui/nodeDrag.js`：提供与具体布局引擎无关的节点拖拽位移、边界保护与坐标相等性计算，由 Single 与 Compare 画布共用。
- `src/ui/pointerSession.js`：统一管理指针捕获（pointer capture）及 `move` / `up` / `cancel` 生命周期清理，供侧栏拖拽调宽、画布平移与节点拖拽共用。
- `src/ui/frameScheduler.js`：将高频指针移动与滚轮事件合并为每动画帧（`requestAnimationFrame`）最多执行一次轻量更新，并在手势结束时精确刷新最终位置。
- `src/ui/workbench_shell_controller.js` 与 `workbench_shell_policy.js`：管理 Navigator/Inspector 的停靠与抽屉、页签、面板宽度、菜单/帮助焦点和搜索快捷键。响应式默认值是纯策略，控制器通过窄接口读写界面偏好及通知视口尺寸变化，不读取完整应用状态或调度布局。
- `src/ui/workbench_context_controller.js`：通过窄 `readContext` 查询刷新模式/对象/作用域摘要、Compare 待应用状态、Focused 控件可见性和诊断入口，不持有业务状态副本。
- `src/ui/canvas_resize_controller.js`：面板尺寸变化时保持图中心与阅读比例，合并高频尺寸更新；通过注入的视口提交回调供 Single/Compare 共用，不重建图或调用 provider。挂载 childList 通知只在 presentation 确认当前 DOM、Host 与 canonical frame 均匹配已提交参考时复用 CSS 尺寸，避免提交后重复强制布局；真实 ResizeObserver、显式 refresh、首次或不匹配挂载继续测量。
- `src/ui/inspector_tabs_controller.js` 在 `#selectionDetails` 内管理 Connections、Attributes、Analysis、Timing 和 Debug Adjust 页签，负责名称复制和各页签的滚动位置。用 ResizeObserver 跟踪摘要高度。更换摘要或释放控制器时解除观察。
- `inspector_pin_groups.js` 按原始引脚和已核实的槽位生成摘要，保留精确映射。`objectDetailsPanel.js` 负责转义和渲染。`inspection_windows.js` 按选区、页签和分区管理锚点与展开项，只在活动页签挂载引脚表。`inspection_model.js` 保留每个槽位和父组的身份。命令按表 100 行、目标 20 项定位，使用原始父项下标。
- **长列表**由 `ui/list_window.js` 计算可见区及稀疏行高差值，`ui/list_surface.js` 维护宿主和测量，`ui/continuous_list.js` 合并滚动、挂载、键盘与焦点。分区共用所属面板的滚动区。`ui/list_registry.js` 按真实宿主注册逻辑列表和展开项，`app/remote_panel_commands.js` 在每次执行时重新读取可见拥有者。过滤和窗口状态不进入源图。独立的 `inspect connections`、`analysis related` 等仍从领域集合读取。
- `ui/list_filter.js` 按原始索引筛选。输入时，大集合分批计算，同一数据和类别下延长查询可复用已完成的匹配顺序。筛选期间保留上次提交的视窗和逻辑页，完成后一次替换。新输入、定位、切换数据和卸载会作废旧请求。筛选失败沿用所属面板的日志与重试。挂载和更新行数时同步建立初始顺序，供即时导航使用。
- 本地搜索按已提交作用域建立一次排序序列，窗口按需取行。`ui/query_list.js` 连接弹层、Path 编辑器与 `ui/query_stream.js`。Live 持有原 reader，单请求向前续取，至多保留 12 批。Path 允许回读，缓存最近的 12 批，`search/path_endpoint_search.js` 保留一个顺序读者。切词、切域、切图、关闭面板都使旧请求失效。Mapping Compare 各类按版本对及组 ID 维护自己的阅读位置。
- `src/ui/timingPanel.js`、`src/ui/adjustPanel.js`、`src/ui/cellDefinitionPanel.js`、`src/ui/objectDetailsPanel.js`、`src/ui/processLogPanel.js`、`src/ui/module_hierarchy_panel.js`：分别负责各功能面板的 HTML 渲染与事件绑定；面板自身不持有全局应用状态，状态变更统一通过注入的窄接口回调或命令触发。
- `src/ui/html.js`：提供全项目共用的 HTML/SVG 安全字符转义与格式化工具。

**UI 层依赖约束**：UI 通过显式 API 调用 `application` 命令、领域特性（`DomainFeature`）与共享流水线，不直接操作解析器 IR 或渲染器内部临时结构。`bootstrap/default_domains.js` 是产品领域的静态注册点。静态依赖门禁仅允许 `ui/` 引用 `app/quickInput.js` 与 `app/processLog.js` 两个无副作用纯工具兼容模块（且这两个模块自身仅依赖 `contracts/` 与 `foundation/`），严禁 UI 反向依赖其他 `app/` 控制器。

---

### 8. `src/application/` 与 `src/app/`

控制器的依赖由 `workbench_controllers.js` 按各自声明的端口装配。导航与分析、画布与比较、输入与远程命令分别由
`workbench_navigation_assembly.js`、`workbench_canvas_assembly.js` 和 `workbench_io_assembly.js` 提供。
跨控制器调用复用已包装的动作，保留领域路由和历史事务。浏览器入口只提供工作台外部依赖。
`history_controller.js` 持有恢复代际与提交事务，`history_restore_executor.js` 通过同一组受限端口应用 Single 和 Compare 条目。

- **入口与执行** `src/app/main.js` 负责浏览器依赖组装与顶层事件绑定，入口和单职责模块的行数受[架构测试](../tests/unit/architecture-boundaries.test.js)约束。`app/workspace_inputs.js` 组合会话查询与兼容投影，Single 与 Compare 通过 [WorkspaceExecution](../src/application/workspace_execution.js) 调用共享作业调度和展示回调。
- **活动与取消** [Workbench Activity](../src/application/workbench_activity.js) 管理活动身份、进度和取消信号。前景与导出各自只保留最新操作，两者可以并行。后台分析与层级分页按作用域并行。导入、布局重试及展示可按信号复用上层活动，由创建者结束。Compare 按 A/B 聚合阶段，已结束活动忽略迟到进度。
- **进度展示** [活动指示器](../src/ui/activity_indicator_controller.js)在活动持续 180 ms 后显示前景或导出浮条，两者可同时显示。无确定总数时显示当前阶段。后台工作默认在状态栏提示。实时数据等待可用 `showWhenIdle` 在两条均不可见时借用前景浮条，沿用原任务身份和计时，允许指针穿透，不参与全局取消。对话框、菜单、搜索结果等先处理 Escape，其余情况下优先取消前景，其次取消导出。
- **候选提交** [ViewTransition](../src/application/view_transition.js) 管理待提交操作。查询预演复用会话命令，不通知会话监听器。视图切换、模块导航、历史恢复和重计算设置在候选图与展示就绪后发布。安装前复核信号、会话修订和请求身份，取消或准备失败时丢弃候选。用户可继续操作已提交画布，历史指针在恢复成功后移动。
- **解析与计算** Netlist 和 AIG 各有独立解析 Worker，处理 Verilog、Timing、Golden 或 DOT、BLIF、Level 输入，按需构建搜索索引。[工作区运行时](../src/domains/netlist/workspace_compute_runtime.js)为 Single、Compare A/B 分开复用 Worker。各自按文档和源修订复用 IR 与有界缓存，完成图提取、投影、测量、布局、路由与 Scene 数据编译。取消在途计算或发生错误会释放对应 Worker。主线程分批保护返回的快照，恢复 Scene 接口并负责 DOM 与交互。
- **JSON 自动识别** 本地文件、服务器混合导入与全局粘贴共用 Netlist 解析 Worker。文件传 Blob，已解码的文本直接传字符串。依据完整根对象区分 Timing 和 Golden，单份替换复用归一化候选。Timing 数据保持只读，Golden 的位置和徽标保留可编辑性。多文件按项识别，依赖排序后逐项应用。粘贴识别有独立的取消信号，确认是附件前保留在途导入。新请求中止旧识别，过期结果不得提交。
- **本地与服务器多文件导入** 同一批次逐份提交 Verilog。独立的[批次解析器](../src/domains/netlist/parse_runtime.js)只复用与上一请求同名、同内容、同媒体类型的连续前缀，向同一个 Worker 发送剩余来源。缓存保留原始解析结果，文件标记和重名消歧只改模块副本。每次仍为合并后的设计重新建索引。解析失败、取消或批次结束时释放缓存和 Worker。
- **粘贴目标** 识别 JSON 时如果前景正忙，等前景结束后再显示可取消的识别任务，沿用原解析信号。提交前复核文档版本、视图、层次实例及侧别。已被取代的识别不再报告失败。
- **工作区结果回传** [计算 Worker](../src/domains/netlist/workspace_compute_worker.js) 根据边和导线标识符的文本量选择整包或[分批传输](../src/foundation/worker_reply_chunks.js)。小结果遇到 `DataCloneError` 时也可转为分批。每个请求独立维护对象引用和字符串表，仅转移本次 Scene 独占的空间索引缓冲区。主线程按请求 ID 和序号逐批接收，处理完一批再索取下一批。完整重组后才保护快照并恢复 Scene，取消或失败时丢弃未完成的结果。
- **已布线图重投影** Debug Adjust 和实时 Timing 会将已布线图从主线程发往计算 Worker，沿用相同的分批编码和逐批确认。发送前捕获可变的 Timing 徽标设置，主线程保留原图和缓冲区的所有权。Worker 在收齐请求后才执行操作，失败和取消都不会安装半成品。
- **导出** [导出任务](../src/application/export_tasks.js)读取发起时的快照，按边和节点分批序列化 SVG。Process Log JSONL 按条目分批生成，Golden Worker 接收精简的图数据，诊断模式另计算布局质量。下载或交付响应前再检查活动是否有效。`cooperative_task.js` 在迭代步骤间检查取消，以 8 ms 为单批让出预算。
- **文档与视图会话存储（`DocumentStore` & `ViewSessionStore`）**：拥有文档、会话记录及其修订号（revision）。Single/Compare 的 roots、active root、选区以及模式/深度由会话命令或显式 `importNavigation` / `importQuery` 写入，旧控制器字段为只读投影，普通命令与计算不再反向读取这些字段。历史、模块工作区、Session 与 Golden 使用同一导入边界；仅有图 ID 的旧快照由 `view_navigation_import.js` 暂存不可变意图，待目标模块/occurrence 图就绪后解析引用，不额外推进计算修订号。Compare 的两侧选区独立，非选中侧的视口更新不切换 Inspector 所选侧。Single 的模式及三种深度由 `readQuery()` 提供，Compare 显式接收共享深度并记录两侧实际查询；查询模式/深度不再从旧字段回读。viewport、layoutPolicy、presentationPolicy 和 overrides 也由会话拥有，`importState` / `view_state_import.js` 只在启动及恢复边界解码旧字段；普通命令和计算不回读旧投影。投影直接复用不可变 viewport、策略与覆盖 Map，视口更新不复制整个覆盖层。产品共享策略由 canonical Single 会话同步到 Compare，两侧 viewport 命令不反向覆盖全局策略。
- **统一视图命令与流水线（`view_commands.js` & `view_pipeline.js`）**：`view_commands.js` 统一处理模块切换、视图模式、查询深度、Focused roots、选中项、视口、布局策略与手工覆盖，并显式返回 `query` / `layout` / `render` / `viewport` / `persist` 副作用标记（纯视口变换或幂等相同值提交不会错误推进计算修订号）。`view_pipeline.js` 固定执行 `query -> project -> measure -> layout -> overrides -> scene` 流水线，Netlist 与测试用内存 AIG 均经由此公共路径完成渲染，公共层不含任何按领域 ID 分支的硬编码。
- **作业协调与渲染代际隔离（`JobCoordinator` & `renderGeneration.js`）**：`JobCoordinator` 基于文档与会话修订号管理同步/异步工作区计算身份，在结果提交前自动丢弃已过期的成功、失败或进度回调；`src/render/renderGeneration.js` 则作为渐进式 DOM 批次提交的独立单调守卫，当新一次画布渲染启动时立即终止上一轮未完成的 DOM 批次挂载。
- **Single 与 Compare** 普通模块视图的 Focused 遍历止于模块端口或子模块实例，跨层导航由 Inspector 的 Hierarchy、Pin 穿墙或双击子模块触发。Compare 先对齐端口顺序，再分别运行 `compare-left-workspace` 与 `compare-right-workspace`，使用就绪的全图计算对比结果。双侧替换由同一操作安装，任一侧准备失败或取消都保留原配对。单侧导航可复用另一侧已提交的图。界面显示 A/B，内部保持 left/right 身份。
  显式 `blackbox` 仍保留模块接口、形式引脚范围和源身份；共享 `hasHierarchyImplementation` 阻止 pin、本体和远程下钻进入不存在的实现，并保留当前工作区。普通空模块不按黑盒处理，显式 `module open` 的接口检查能力不受此门禁影响。
- **阶段缓存与提交产物**：`workspaceArtifactCache.js` 采用带容量权重上限的 LRU 缓存复用不可变的全图与自动布局产物；缓存键包含文档、源码指纹、会话、模块、查询、布局引擎及布局策略依赖（排除视口与选中状态）。`ArtifactStore` 则按 session/kind 保存经修订校验后提交的不可变产物，随会话/文档清理；它不是第二个 LRU 阶段缓存。
- **符号切换**：Single 和 Compare 共用 `Gate symbols` 偏好，`Connections` 按工作区保留。工作区将生效符号几何纳入布局和历史恢复的身份。几何保持一致时复用布局，换边时按现有 provider 调度测量和路由。新的图、Scene 与设置在候选画布准备好后共同发布，Compare 的两侧一同挂载。
- **共享领域查询与纯数据快照**：`domains/netlist/netlist_view_query.js` 同时服务 `netlistFeature.queryView` 与生产 `moduleWorkspace`，统一 whole/Focused/Search-first 的选择与显示变换；工作区保留缓存、测量、布局与 Scene 编排。`graph_overrides.js` 拥有领域覆盖快照，`contracts/object_ref.js` 拥有引用列表复制；Cell Config 统计和推断在 `cell_definition_query.js`，UI 仅渲染和读取表单。
- **Debug 能力**：`app/debug_editing.js` 从页面 URL 的显式 `debug=1` 一次性读取能力，默认关闭且不持久化。`workbench_controllers.js` 为 Golden 控件、Single/Compare 拖拽、Inspector 编辑和远程导航注入同一窄能力对象。Golden 诊断导出由 UI 与远程入口检查这份能力，无需开启 Adjust；普通 Golden 存取和独立 SVG 导出继续可用。切换 Adjust 会推进编辑代际并取消画布手势；已排队/挂载中的拖拽及旧 Inspector 回调不会在关闭或重新开启后提交。共享路由与 Session/Golden 已有覆盖恢复不受 Debug 开关影响。远程拒绝保持原异常，由 `remote_workbench.js` 拥有命令日志并记录一次 `DEBUG_REQUIRED`。
- **应用用例与兼容入口**：Single/Compare 的 Debug 节点拖动与尺寸调整仅更新预览，松手后由工作区 Worker 基于自动图和手动覆盖重算路由与 Scene，不调用布局 Provider。无 Worker 时保留 `application/adjusted_view.js` 同步路径。`view_effects.js` 统一合并命令 effects、拒绝/无变化短路及计算、轻量 UI/viewport、成功后保存的顺序；`focused_view_command.js` 和导航控制器通过该边界贯通 Single/Compare roots、模式/深度、搜索与连接 reveal。无变化请求仍检查产物就绪；在途 Focused 等操作重新绑定当前工作，避免过早使用旧图。手势预览的保存仍延迟到提交边界，Adjust/timing 等领域用例保持各自计算职责。`session_persistence_controller.js` 组合快照 codec 与 `debounced_persistence.js`，只负责保存及失败/恢复通知；`persistSession()` 不修改历史。控制器以 `historyActions` 声明用户操作，事务按同步段捕获嵌套命令，显式绑定的异步回调更新本操作历史项；若同步阶段无变化，首次异步有效变化才追加，保留撤销基线；新操作或历史导航使旧回调失效并走取消收尾。pan/wheel/drag 在手势完成时显式提交，布局完成和选区投影不追加条目。历史恢复同时校验恢复前的请求身份，避免复用过期的 Adjust 图。实施证据见 [架构收敛计划](plans/architecture_refactoring_2026_11.md)。
- **不可变会话快照與事务化视图历史（`viewHistoryTransaction.js`）**：`ViewSession` 中的策略与手工覆盖均为深冻结的不可变快照（含嵌套 `Map` / `Set`），任何状态修改必须经过 store 命令更新。复合视图操作通过 `viewHistoryTransaction` 在最外层操作完成时一次性提交单条历史快照。
- **启动协议与持久化边界（`startupController.js` & `src/persistence/`）**：`startupController.js` 通过注入的处理器按序执行 `Cell Config`、网表、时序、目标模块与初始聚焦动作，相关的编解码器统一收敛于 `src/persistence/`。有文件的启动由 `app/startup_ir.js` 在独立授权下接收并校验宿主快照。只有目标参数时沿用无文件的 v1 清单。
- **工作台界面偏好与视口桥接**：`contracts/workbench_ui_preferences.js` 定义面板开关、宽度与页签的规范化契约；`persistence/ui_preferences_codec.js` 处理版本化编解码，`platform/ui_preferences_storage.js` 封装 `localStorage`，`app/ui_preferences.js` 负责默认值与失败报告。该存储与网表 session、Cell Config、Golden、ViewHistory 分离，不保存网表或新增领域状态。`app/workbench_viewport_bridge.js` 将 shell 尺寸调整桥接到既有 Single/Compare 会话的 `viewport.set`，不记录视图历史、不重新布局。

`viewportFrame` v1 是 camera transform 的参考元数据：`{version:1,viewBox:{x,y,width,height},viewportSize:{width,height}}`，size 为 CSS px，不含 DPR/client 偏移。transform/frame 经同一 `viewport.set` 原子更新；frame-only 更新不推进 computationRevision、不进入布局缓存或新增用户历史。Session、内存历史、已有 Compare 快照和配对记忆保存有效 frame；模块工作区仍不记 camera，普通 Golden 加载仍 Fit。

`app/workspace_viewport.js` 在挂载前按同次 canonical transform/frame 计算重投影，`workspace_presentation.js` 负责两侧 preflight、安装、camera 提交与失败回滚。旧 Canvas Host 保留到完整事务 finalize，后侧失败可恢复前侧 Host、注册、frame 与 camera。已有有效工作区的 SVG 替换也在 detached 候选中按原预算分批生成，完成安装后才发布产物；未要求离屏准备、且没有旧画布可保留的首幅 SVG 允许可见渐进渲染，取消时可清除未完成部分。Single/Compare 请求依据匹配当前 graph 的已完成挂载保留旧状态，过期请求不发布 frame。历史复用已挂载工作区时也经同一重投影入口；Cell Config、spacing 和 Timing 刷新不再另写旧 raw transform。新模块/未来 Scene 的 Fit 意图为内部 null，不能在旧 Host 仍挂载时捕获成旧 frame；显式当前画布 Fit 才直接捕获当前参考。

旧存档有 camera、缺 frame 时，明确的 archive 导入边界保存内部 undefined 意图，待目标几何就绪后按旧零原点 extent 解释；普通运行期 transform 导入不会被误当旧档。异步挂载前的 pending Fit 在内存历史中保留 null；持久化时同时省略对应 camera/frame，两者都缺失的恢复直接 Fit。普通手势即使回到数值 identity 也不改变参考，只有显式 Fit/reset 意图可以更新参考。未知版本或坏 frame 只将 camera 回退 Fit，Session / 历史的拥有边界以 `viewport.frame-invalid` warning 记录原异常，其它有效状态继续恢复。`session_view_restore.js` 与 `history_viewport_restore.js` 分别拥有这些兼容导入；纯 frame/投影函数不写日志。
- **工作台装配**：`app/workbench_ui_bootstrap.js` 组合 shell、Inspector、Process Log、上下文展示与视口适配，通过窄查询、订阅及回调接入既有会话；UI 新增状态留在各控制器或界面偏好契约中，不扩大 legacy ports 或将全局 state 传入新控制器。

---

## Linux 单文件启动器与 EDA 集成边界（2026-10-21）

- `native/` 编译生成独立的 Linux 单文件服务进程 `ngb`，不将 Verilog 解析器、布局引擎或 HTTP 服务静态链接进宿主 EDA 主程序。
- 顶层 `CMakeLists.txt` 与 `native/CMakeLists.txt` 共享 `ngb` 构建目标；构建期自动扫描并嵌入全部前端静态资源，运行时无需外部 `src/` 目录。
- 原生启动器在 `ready` 前检查并解析启动文件。存在启动网表时校验目标模块和聚焦实例。`ready` 表示服务与启动数据就绪，浏览器随后处理工作区应用和布局。
- 会话状态管理采用 `<state-file>.lock` 独占文件锁防止并发冲突，结合可执行文件 inode、精确命令行状态路径与进程启动时间戳（`processStartTicks`）严格校验 `stop` / `--replace` 的进程所有权，并通过 `0600` 权限临时文件加原子 `rename` 写入状态。
- 内置 HTTP 服务对并发连接数、请求头大小与读写超时均设有严格上限；`tools/eda/ngb.tcl` 通过解析 `ready` 消息等待服务就绪并保持管道，将所有异常真实抛回 EDA 宿主。详见 [Linux 指南](LINUX_SINGLE_FILE_LAUNCHER.md)。

## 数据模型与错误处理原则

### 本地选区事件流

`remote_selection_events.js` 订阅 canonical ViewSession 提交，按活动文档、模块、侧别和会话校验，
80ms 去抖并串行发送；只在宿主报告有订阅者时发布，不读取 hover 或扫描画布 DOM。
Node/Python/C++ 的 `/api/workbench/events` 复用配对 token 和回环/同源鉴权，保留有界的 128 条重放缓冲。
`sessionId`/`pageId`/`eventId` 由宿主赋值；浏览器只发送有界选区事实。订阅代际经两条 poll lane 通知，
包括两次 poll 间隙的变化；不同后端共享相同事件语义。

发布失败由前端 `workbench.events` 边界记录原异常为可恢复 warning，code 为 `events.disconnected`；
去重隔离到文档/版本/侧别，旧任务与页面关闭不污染新文档。宿主拒绝和连接写失败归各自传输边界，
不保留事件正文或凭证。Tcl 使用原生非阻塞 socket/fileevent，回调异常独立于连接失败。

### Live Provider 数据面

`contracts/data_provider.js` 定义只读 DTO/JSON-RPC 及有界校验；`platform/provider_client.js` 拥有
请求身份、取消、超时、版本/作用域校验和单次失败诊断。损坏 JSON 的原始 SyntaxError 向调用者传播，
日志通过 foundation 的弱引用诊断快照保留原异常身份及去重关联，省略不受信的 JSON/RPC 响应正文；
外层重新记录同一异常仍得到安全诊断，调用者的原始 cause 保持不变。`wasProviderRequestReported` 避免重复归因。
Node/Python/C++ 仅按固定 `/rpc`、`/events` 做回环鉴权字节代理，不解析网表，凭证不进入浏览器。
原生启用 Provider 时预留控制容量，将空闲 page poll 配额从 16 调为 8，普通模式保持原配额。

`application/provider_document_loader.js` 管理初始有界快照，领域 Adapter 直接生成 Module/DocumentEnvelope。
[实时输入](../src/app/live_provider_input.js)将连接、模块获取和首图准备归入同一 ImportRequest，成功后经显式 `preparedDocument` 能力进入既有导入边界。
文件/文本/Session 路径无法借此反序列化任意内存文档。Provider 文档没有伪造的源文本，导航历史与
源文件持久化分别判断；普通文件的混合来源追加明确失败。新文档接受后释放旧文档及其会话。

源方向事实保存在不可变 Module 的 `providerGraphOverrides`，在共享图构造及层次模板拥有边界合并；
显式用户覆盖优先，源事实不写入 Session 手工编辑，也不会开启 Debug。Parser、布局和通用渲染继续不理解 Provider DTO。
完整规范和聚焦验证见[Live Provider Contract v1](design/live_data_provider_contract_v1.md)。

`application/live_provider_session.js` 拥有快照期内的 revision/SSE、STA 生命周期和跨 Single/Compare 新鲜度失效；
层级树按展开的 occurrence 在后台分页，关闭面板会中断请求。手动刷新 STA 走前景活动，自动刷新在后台获取数据，等待已有前景视图操作结束后再尝试展示。时序匹配与 Scene 重建使用独立的 Worker 任务，同一取消信号贯穿网络和展示。
`remote_netlist_context.js` 提供窄来源/视图/提交端口，业务用例不读取全局 state。
runtime 来源能力通过 immutable Module 的 WeakMap 注册，不进入 IR、Session 或序列化文档。
可用 revision 与已显示 sourceRevision 分离；事件不会替换源或布局。时序投影保留 sourceTiming，
清除不匹配的有效指标，再经共享 presentation 事务提交图、Scene、state 和 Host；不调用布局 Provider。
失效数据在候选展示前就停止参与后续计算，DOM/state 提交失败可回滚，取消和过期工作不记错误。

[实时工作区查询](../src/app/provider_workspace_query.js)在 Worker 中解析 Focused 或 Show Path 的源引用，主线程持有客户端并发起 RPC。Worker 复用已准备的全图，验证返回的引用后继续 ROI 投影与布局。网络等待和本地计算分别报告进度。取消请求或释放来源会中断正在执行的 RPC 或 Worker，提交前复核来源与可用修订。

跨层 ROI 的 sourceRef 保留真实 source module/occurrence 与图内唯一连接 ID。共享 source snapshot 查询
先验证当前图 provenance 和 live capability，再取真实源模块的完整连接用于 Inspector，不把 ROI 当成完整源图。
ViewSessionStore 的 `setSelectionRefValidator` 是进程内窄策略：只允许经当前 provenance 证明的跨 unit 选区，
不放宽 Focus roots，不写入 Session；默认归一化仍拒绝外 unit 引用。旧图消失后清除这类选区。
正向 proof 只按精确 source/graph/library/context 身份缓存，wheel/viewport 更新不扫描 ROI 或重建源图。

Pin 穿墙从 occurrence 的连接模板解析实际端口位映射。Single 与 Compare 先用目标参数环境构建候选画布，再提交模块、occurrence、选区和视口。Compare 两侧各自保存 occurrence，导航保留另一侧画布和隐藏的 Single 工作区。目标未验证或候选失败时保留当前模块，导航边界负责结构化日志。

Provider 显式 `blackbox=true` 的实例保留模块接口、形式引脚范围和 typed pin 身份供检查，但不提供进入实现的导航目标。Pin 穿墙返回 `hierarchy.pin-unresolved` warning，携带 `reason=blackbox` 与保留旧工作区的 outcome；普通空模块不因没有内部 cell 被当成黑盒，显式 `module open` 仍可查看接口。

### Net 布线排除覆盖

`graphOverrides.unroutedNets` 保存当前视图不布线的 canonical net 名称。Netlist 领域的
`net_routing.js` 在 Focused 查询之后、fanout hub 与布局之前生成派生图，沿 assign 别名组解析排除集，
常量赋值不连接独立的 net 别名组；显示 assign 时仅移除被排除赋值自己的输入支路。
保留真实单元和引脚，仅去掉对应连线及孤立的 Focused 边界。派生图的 `unroutedNets` 仅包含当前
查询内被隐藏连线所属的别名组，视图外目标仍走搜索的 Focused reveal。完整图仍用于分析、搜索和详情，
自动布局与 Adjust 只消费派生图。Single/Compare 共用该投影，Compare 每侧独立；覆盖经现有命令、
ViewSession、模块工作区、历史和 Golden 保存，Single 当前模块的排除列表同时写入 session 快照。
空列表沿用默认布线。

### Focused 别名与外部 fanout

隐藏 assign 时，`analysis/aliasNormalizer.js` 按连接位迭代追溯驱动，在寄存器、门等实际驱动处停止。纯 assign 环和依赖该环的链保持可见，独立且有来源的链仍可折叠。环内成员数不含下游链。可见 assign 作为独立节点参与路径查询，边界、属性和 Show Path 只把已折叠的别名合并为同一身份。旧 Focused 根按完整图中确实折叠的 nodeId 恢复为对应的 canonical net 根。

同一末端的扇出共用 `collapsedAliasNodeIds`。当按不同末端展开会超过已折叠的位数时，图保存一份扁平的 `collapsedAliasParents`，边只保存 `collapsedAliasHead`。层次概览和重收敛分析都识别这两种来源表示。Bus 投影保留同一物理信号重复接入的各个负载位置，由 Join 组合目标总线。

隐藏 assign 的活动视图在 fanout hub 之前为别名边附加 `routingNet`，以稳定的别名组名称标识布线身份；
逻辑 `net`、显示标签与源图保持不变。Hub 分组与共享布局线网键消费该身份，仍按驱动节点隔离；
常量赋值不合并独立信号。同一逻辑常量驱动多个独立线网时，`constant_driver_projection.js`
在 fanout hub 之前为各布线组派生独立的常量图元和出线锚点，保留逻辑边、常量 ObjectRef 与路径映射。
显式历史投影适配由 `preserveLegacyProjection` 控制。

活动 provider 的 Focused 查询沿共享 assign 别名索引解析 net 根，保留会话中的原始 canonical 名称。
边界投影对完整图做一次索引查找扫描：若外部驱动已有输入边界，且同一物理 net 仍有范围外负载，
增加从该输入边界到输出边界的延续连线，不扩大真实 cell 的可见范围。Fanout 深度为 0 时仍为已有
可见分支（含输入边界）的 net 保留输出延续标记，仅停止真实 cell 扩展；关闭 net 布线则一并移除标记。
折叠 assign 后的别名按相同驱动归组；外部负载优先归属同名输入边界，
否则归属稳定排序的可见别名边界，每条隐藏支路只记录一次，延续连线沿用该输入的 net 身份。
常量值不连接独立别名组。Single/Compare 共用此路径。历史输入的显式诊断调用可使用
`preserveLegacyProjection` 读取旧别名根与边界投影，该选项纳入自动布局缓存标识。

### 数据模型核心不变量
- **双名称保留**：线网、端口与实例统一使用规范化名称（canonical name）作为内部标识，同时独立保留显示名称（display name）。
- **结构选位**：Parser 保留基名、转义写法、选择范围及源位置。`netlist/connection_resolver.js` 在模块声明齐全后解析连接，统一裸向量和选位。真正重名的转义标量使用独立连接键，来源显示与原 IR 保持可查。展示所需的隐式位展开放在模块级预算中，按明确写出的标量或位的引用保持线性规模。
- **物理槽与形式引脚**：图和层次保留连接序列的物理槽，以及原始形式端口名和方向。路径、Inspector 和时序消费相同的已解析端点。Alias 折叠保留每条接线的来源身份。
- **层次实例身份隔离**：`ObjectRef` 可携带 `occurrencePath`；同一模块定义在不同层次实例路径下的对象拥有独立的选中状态、聚焦根身份与跨层连接上下文。
- **职责归属明确**：转义标识符在 `parser` 层完成规范化；`assign` 别名保留在 Netlist IR 中，仅在后续图提取/展示变换阶段按策略折叠；每个单元与引脚的推断来源（`library` / `rule` / `fallback` / `unknown` / `user-config`）全程可追溯。

### 错误处理与容错原则
- **精准语法定位**：解析错误需提供所在模块名、源码行列范围及上下文附近词法标记（token）。
- **未知单元优雅降级**：未知单元类型（unknown cell）渲染为黑盒（blackbox），未知引脚方向在界面中给出诊断提示，均不中断整体绘图流程。
- **模块级故障隔离**：只要文件整体语法结构可恢复，单个模块内部的解析异常不应阻止同一文件中其他正常模块的浏览。

### 过程日志与错误诊断

`app/processLog.js` 保存有容量上限的页面内存日志，`foundation/log_details.js` 负责可序列化、递归脱敏且有深度/节点/文本预算的诊断快照。错误边界以 `details.error` 传入原异常，并只附带必要操作上下文；日志不修改异常或源数据，不保存完整输入。`persistence` 与 `runtime` 是独立阶段。

`ui/process_log_controller.js` 管理过滤、复制、JSONL 导出和错误展开，并通过注入的 window target 安装 `runtime_error_controller.js`。全局监听观察 error（含捕获阶段资源错误）和 unhandledrejection，不阻止浏览器默认报告；仍在缓冲区内的同一异常对象避免被全局监听重复记录（淘汰或清空后可再次记录），主动取消不作为错误。监听可释放，日志接收端故障有重入保护。日志初始化之前的脚本故障仍由浏览器报告。Worker 通过有界诊断快照传递原始错误栈与 cause。已取消和被替代的活动由 `app/workspace_activity.js` 记录 debug 事件，包含操作名、阶段、活动 ID 和耗时。

存储边界提供保留原始异常的结果接口，同时保留旧调用方的值/布尔返回接口。`app/workbench_storage.js` 通过窄回调管理启动读取与离开页面前保存，在日志初始化之后报告恢复失败；会话持久化控制器对连续自动保存失败只报告一次，恢复后记录一次成功。Cell Config 的持久化提交与后续刷新分开报告，导出失败归入 `export`，日志仅携带操作上下文而不附带完整快照。

日志元素映射归 `ui/workbench_elements.js`；main 的入口行数上限继续随完整职责抽取收紧，以架构测试中的当前门限为准。

Process Log 控制器在初始化和实际写入 warning 或 error 时向当前窗口派发 `ngb:process-log`。事件只含级别和限长的诊断代码，初始化代码为 `log.ready`。验收监听在页面脚本执行前安装，独立于列表筛选与清空。监听失败不改变原始异常、去重或 JSONL 导出。测试侧按[动态验收规则](release_acceptance.md)另行核对浏览器和后端日志。

终端侧日志由各宿主的独立适配器负责：`tools/terminal_log.mjs`、`terminal_log.py`、`terminal_log.sh`、`native/launcher/TerminalLog.h` 和 `tools/windows-launcher/TerminalLog.cs`。共同使用带时间、级别、进程号与事件的 JSONL 格式，按进程分开运行/错误文件并限容滚动；文件故障降级到 stderr。HTTP 请求记录方法、去掉查询串的路径及状态码，不记录正文。Node 的流读取异常在请求边界处理，原生与 Windows 的工作线程异常在请求边界处理；已捕获异常不作为成功操作报告。交互终端提供可读的启动摘要与命令回执，管道和非交互启动保持 ready 协议，cmd 重定向与显式 --json 保持完整回执，日志不通过页面 API 暴露，Bash 保留 exec 交接语义。进程强杀不保证退出记录；终端日志与浏览器 Process Log 没有隐式汇聚。

## 可选 Liberty 附件契约（2026-11-10）

`parser/liberty_lexer.js` 与 `liberty_parser.js` 保留接口组、必要属性与 source span，扫描时跳过 timing/power 数组。`infer/liberty_model.js` 生成冻结 Library IR，`liberty_function.js` 做固定预算的布尔分类。库不嵌入 Verilog IR，不转写用户 Cell Config。

直接解析、流式接口提取和开发期目录盘点共用 `parser/liberty_statements.js` 判断语句边界。只在丢弃的元数据已有值或调用括号闭合后，才允许未转义换行分隔语句。下一行的 `{` 仍属于前面的组头。接口属性必须有分号，第二个赋值符不能被吞入上个属性。直接解析错误使用 `liberty.syntax-error`，流式扫描错误使用 `liberty.interface-extraction-failed`，两者都携带当前输入的行列。

`infer/cell_semantics.js` 是普通图与层次模板的共享字段解析入口。真实 module 定义保持身份和已声明方向；leaf 方向顺序为 override → user-config → library → builtin（无附件时）→ rule/fallback，显式 unknown 保留。缺失接口和冲突产出诊断；`internal` 与 `pg_pin` 不参与外部数据连线。顺序/三态与未知 function 保守显示，显式附件的原始 function 保留。

Cell Config 的 `AUTO` 保留门类别的自动推断来源和逐输出依赖，仅应用保存的显示名称与显式引脚方向覆盖。编辑器按 canonical pin 汇总，显示拼写差异不生成重复接口；新建内置类型或受支持的命名接口定义默认选择 Auto，保存时只保留相对自动方向修改的引脚。显式 `BLACKBOX` 仍拥有优先级，旧定义不会被自动改写。浏览器和 Python 服务共同接受扩展的门类别。Show Path 使用已经解析的引脚方向和实际连接追踪当前层级，不要求类型具有已知功能依赖。

内置目录按 IR 的 canonical cell 名精确匹配，不再次去除转义前缀，并校验实际连接的标量引脚；可省略未连接的输出/电源，但缺失或被覆盖为未知的依赖输入不能证明组合贯穿。同名语义冲突从目录排除并禁止重新落入命名猜测；不匹配接口产生 `builtin-interface-mismatch`。门外形遵循独立的 `Gate symbols` 选项，新工作区默认 `conventional`，旧会话缺失设置时仍按 `rectangle` 恢复；`conventional` 为 AND/NAND/OR/NOR/XOR/XNOR/BUF/INV 提供标准符号。复合门使用明确类型和矩形，AOI/OAI 带输出反相泡；`builtinInfo` 继续保留类别、来源族和逐输出输入集合。Liberty 对正输入、无重复依赖的两级 AND-OR/OR-AND 及整体反相按 AST 识别 AO/OA/AOI/OAI，其余函数保留复杂或不支持状态；已知常量、锁存器、其它顺序、三态及有函数的多输出接口也保留明确类型。显式 module、Cell Config、实例覆盖与 Liberty 附件保留优先级。

`builtinCellRecognition` 在 full graph 构造前选择，纳入 full graph 和层次模板缓存身份。Single、Compare 和领域查询默认启用内置识别，`preserveLegacyProjection` 兼容投影禁用内置识别。命名策略版本进入全图、层次模板及领域查询缓存。`cell_recognition_log.js` 在有效工作区成功挂载后按 Single/Compare 侧聚合一次识别警告，保留文档、模块、请求、数量与有界样本；接口拒绝、命名歧义及预算停止区分 code，正常未知类型不报错，取消或过期工作不记录新图的警告。实际异常仍由原工作区/Show Path 操作边界以 `details.error` 记录。

[Liberty 导入](../src/domains/netlist/liberty_import.js)拥有页面生命周期内的不可变附件，通过 generation 和 AbortSignal 拒绝过期结果。解析失败保留旧附件。通用 `application/cooperative_task.js` 驱动迭代，UI 通过窄命令和查询导入、取消或卸载。元素绑定归 `ui/workbench_elements.js`。

`domains/netlist/liberty_source.js` 在同一附件导入生命周期内读取浏览器本地 File 的有界字节流，支持 gzip 解压、协作让出和取消。大文件和压缩文件与服务端、开发期工具共用 `parser/liberty_interface_extractor.js`，只有不超过 64 MiB 的接口文本进入既有 parser/model。源和解压后各限 16 GiB，保留的 function 不改写。小型未压缩文件直接解析并保留源位置。提取模型带不可变 `sourceProjection` 与 `[interface]` 来源标记，明确解析 span 属于提取文本。失败由导入或命令拥有者保留原异常、请求及文档上下文，取消不记 error，旧附件仅在完整成功后替换。

`cellLibrary` 显式传入 workspace/feature 查询。full graph、布局衍生缓存与工作区 identity 使用不可变库引用身份；层次模板缓存同时核对库、配置、覆盖引用。替换/卸载取消旧工作区任务并通过现有 Single/Compare 生命周期重建。服务器传入的库模型经 `domains/netlist/liberty_remote_model.js` 校验后提交给当前页。库不会序列化到 Session、Golden 或 localStorage。

具体支持子集、资源限制与验证入口见 [实施计划](plans/liberty_reader_implementation.md) 和 [验证报告](research/liberty_reader_validation.md)。

## AIG Single 领域接入（2026-11-15）

`app/aig_view_commit.js` 在旧会话仍有效时同步安装候选 DOM、对象索引与侧栏，失败则恢复旧挂载和会话。画布交接完成后，图选择器的显示异常按可恢复警告处理。集合 v3 清单为 Level 附件增加可选的 `levelIdentity`，缺少该字段的旧记录沿用原有校验，成功保存时补写。身份不符时隔离附件，保留主图和原记录，用户确认舍弃且候选成功打开后才移除附件。

`contracts/aig_identity.js` 在文档内复核来源或映射绑定。Objects、Names、全局搜索、Inspector 和路径命令共享规范对象，显式命中另外保留信号、用途和极性。命令行分页从 `ui/aig_navigator_rows.js` 读取纯数据，由 `app/aig_command_rows.js` 构造精简回执。路径候选与距离索引分开建立，批次调度计入折叠的来源和名称。

AIG 解析回复完成整棵对象图的只读保护后才允许复用内部记录。全图查询按不可变文档缓存，派生视图仍有独立的显示查询。结构 Worker 接收分析所需的拓扑数据，完整 CI 字段留在文档侧。高扇出高亮按帧应用差异，新选区以实际已绘制的角色为基准。

`domains/aig/aig_level.js` 在归一化编号与源名称绑定之后解析层级记录的目标，在派生模型上从 PI 的 AT 传播拓扑层级。内部节点的显式 AT、RT 和 Slack 作为报告值保存。附件通过 AIG 候选工作区校验并随图提交，服务器附件只传结构化行供浏览器绑定，集合按来源分别归档。[Level 文件规范](design/aig_level_format_spec.md)

BLIF 的 `ci/newCiLv` 多列表格由独立 `aig_ci_level_text` 分支解析，按直接 `.inputs` 源名精确绑定 PI，只有 `newCiLv` 设初始层级。`ciInputData.fields` 保存有序原文本字段，Inspector 的长字段表按需展开，按原索引复制。元数据不进入拓扑和布局算法。新旧 Level 附件共用候选提交和集合恢复，互相替换时清理旧字段。`foundation/delimited_fields` 提供领域和通用导入共同使用的纯文本拆列工具。

`blif_display_names` 在 canonical 身份确定后派生标签，排除别名和生成引用对真实定义名的覆盖：单字母前缀加尾部数字保留全名，其他前缀仅显示尾部数字，无尾部数字保留全名。PI/AND/PO 共用规则，XOR 辅助点保留生成标签，常量标签不变；ABC DOT 保持原策略。内部 ID、源 CI 匹配与展示标签分别拥有独立语义，两种投影及搜索共用派生模型。

BLIF 归一化 v3 在折叠别名和生成显示标签前取定义 ID。无尾号输入排在最前，带尾号的输入和门按末尾十进制数排序，与前缀和级数无关。同号按完整原名区分，无尾号门按层级和原名排列。比较时只去掉尾号的前导零，用位数和数字串比较，避免浮点精度损失。常量保留 `n0`，输出端口独立分配 `poN`。编号后按类型和级数稳定排列模型节点，保持求值的拓扑顺序。改名或跨格式导入可能改变编号。

ABC DOT 继续使用 v1。公共工作区在创建候选会话前调用领域的 `restoreView(document, restore)`，不读取领域字段。AIG 恢复器只为有旧对象引用的 BLIF v1/v2 存档从原 AST 重建对应的旧编号，按定义、极性和原始输入槽迁移节点及边选区、来源映射、Focused 和 Show Path。保存实际版本后不重复迁移。失败仍由原候选工作区边界记录并保留旧视图。

- `domains/aig/` 解析 ABC DOT 和平坦组合 BLIF。parser 保留 cover、注释和源位置，语义层将最多两输入的函数归约为常量、别名、AND 和反相边。XOR/XNOR 的辅助点保留生成声明来源。规范化保留输入槽与极性，以独立索引绑定设计名、driver 与输出端口，搜索和映射表共享该身份。
- ABC DOT 的默认标签会应用到多个节点，`\N` 会替换为完整节点名。语义层在拼接前检查所有逻辑节点展开后的标签总长度，上限与源文本相同，均为 16,777,216 个 UTF-16 代码单元。超限时以 `aig.dot-label-limit` 指明触发限制的节点及源位置，保留原工作区。
- `aig_view_query` 从源模型提取多根 Focused 子图。真实节点与内部边交给结构分析；截断处的显示节点和带极性的边交给 Graphviz、Scene 和 SVG。整个文档的搜索索引仍可定位范围外对象。存档保存规范化版本、roots 与两向深度，恢复时在已重新导入的文档上校验 roots。
- `bootstrap/default_domains.js` 静态注册 Netlist 与 AIG。AIG 的 `createWorkspaceStages` 贡献通过公共 `runViewPipeline` 执行；应用公共层没有领域 ID 分支。AIG 曲线使用 `curve-geometry.v1` 的中心/边界、三次样条路径、箭头及文字坐标，不进入 `edge.points`、wireRoutes、正交 validator 或 Adjust。
- `application/domain_workspace.js` 在独立候选 Document/ViewSession 中运行 JobCoordinator，首个 Scene 成功后由装配层在分离 DOM 中渐进挂载并原子提交。展示重新布局使用独立候选 ViewSession，共享当前不可变 Document，并将候选 presentationPolicy 传入流水线；释放旧会话不关闭仍被使用的文档。失败、取消、过期成功或错误不会替换当前视图；候选和旧文档的 jobs、sessions、artifacts 随生命周期释放。
- `application/import_requests.js` 统一文档输入的请求生命周期，由 `workspace_services` 创建并显式注入 AIG、quick-input 与启动清单控制器。文件选择、拖放和粘贴在读取前使旧请求失效；启动 fetch、后续各导入阶段及错误回退均受同一请求保护，取消候选不清除已提交工作区。`app/workbench_input_bindings.js` 负责 quick-input 接线，通过注入的导入路由与批次优先级，在 AIG 中先成功载入 Netlist 再应用其附件，Netlist 内保留库文件优先策略；`app/workbench_startup.js` 组合存储恢复与领域启动。
- `platform/graphviz_runtime.js` 按需启动静态 module Worker，固定 Viz.js 3.31.0 / Graphviz 16.1.0。WASM 内含于 `vendor/graphviz/viz.js`，资源哈希和许可由离线清单校验。终止 Worker 可中断同步计算，20 秒硬超时，之后按需重建。
- `app/domain_workbench.js` 是领域装配与 legacy 工作台适配器，不传递完整全局 state。命令路由在活跃领域能力边界拦截旧操作；Netlist 控制器保留现有职责。异步 Cell Config 的全局配置保存与界面更新分离，后者通过窄 `present` 回调重新经过领域路由。`ui/domain_canvas_controller.js` 复用 viewport、pan、pointerSession 和帧调度，手势中仅变换 DOM，结束才保存会话；跨文档手势由代际保护隔离。领域通过 `viewport.read/preview/commit` 与共享 resize 边界交接当前可见视口，预览通知不持久化；未采用该接口的工作区保持原有行为。
- 通用文件、拖放、全局粘贴及 Paste AIG 对话框通过 `quickInput` 分类，`workbench_input_bindings` 将 AIG 文本和当前 import request 交给 `domain_workbench.imports.openAigText`。该入口沿用同一个请求，不自行取消发起者；失败回传给对话框保留输入，旧 Scene 只在新工作区提交成功后替换。专用 Open AIG 按源内容/文件名推断 DOT 或 BLIF，不把 `.txt` 强制当作 DOT。
- AIG Navigator / Inspector 的纯呈现器消费索引与查询回调，`ui/aig_list_views.js` 按图、对象、结果和栏目管理位置。Source 的两组独立定位，兼容页数按较长组计算。`ui/aig_panel_interactions.js` 拥有组合输入与重绘后的键盘焦点，使用窄操作/筛选回调接入。选择复用缓存筛选与对象索引；高亮仅改受控图元属性，不解析、分析或布局。样条有独立透明命中路径，反相槽位从不合并。
- `app/aig_collection_bindings.js` 连接文件入口、示例、图管理和 Level 移除。`app/aig_collection.js` 在确认激活后提交当前条目，按图保留视图。当前页面内的后退和前进历史由 Focused 控制器按图维护，移图时释放。图名可以重复，条目编号不重用。
- `persistence/aig_collection_storage.js` 将单图和多图统一保存为 `ngb.aig-collection.v1` 清单（纯本地为版本 3，含服务器来源为版本 4）和按图分开的 `ngb.aig-source.gN` 来源记录。图和 Level 各自保存本地原文或服务器身份与引用。重载时非活动图也会重新获取并校验服务器结果，切图复用页内模型。旧的 `ngb.domain-workspace.v1` 单图存档仍可读，成功保存时迁移。先校验清单身份，再逐项核对来源和规范化版本。缺失条目单列提示，其他图可恢复。存储失败保留内存状态，提示重试，在来源集合变化或主动重试前停止重复写入。
- Graphviz 几何缓存最多四项、合计 20000 节点。运行时按图分配身份，独立导入以文档隔离。缓存键还包括规范化和显示版本、字体、引擎版本、样式、范围、完整 DOT、标签与分层。相同条目切回或只改 Level 备注可复用相同投影的几何。源文档、分析、选区和视图修订按本次请求提交。Worker、WASM、场景和几何不落盘。
- 仅结构编号路径使用 `aig_refinement` 和 `aig_shared_symmetry`。前者只重算分组拆分波及的邻接签名，后者仅在证明存在保持分组、方向、相位和重边数量的一一映射后跳过等价分支。结构编号工作量耗尽时，`aig.identity-budget` 记录节点数、已用工作量和上限。BLIF v3 不进入该搜索。
- Graphviz 曲线转换可接收投影提供的完整纯文本 `nodeLabels`，以原始标签补足 JSON 绘图命令对连续反斜杠的截断，位置、对齐与空行间距仍来自引擎。AIG 投影提供该映射，显示版本为 10。Standard 与 Logic View 都可按同一驱动和相位跨越的实际层数为长扇出加入临时分叉。`aig_fanout_routes` 在公共几何转换之前校验并接回各原始边的曲线和箭头。模型、独立 DOT、选区和 SVG 都只保留原节点与原边。
- AIG 邻接高亮通过 `selection_highlights.js` 查询缓存入边/出边索引。端口选择按广度优先遍历扇入或扇出，每条连接为一级，共享节点按最短有向距离到达且最多展开一次。展示策略 `connectionHighlight` 默认为 `all`，`off` 关闭高亮，正整数则限制遍历层数。旧存档的 `neighbors` 开关映射为 `all` 或 `off`。选中 AND 时分别沿入边和出边从该节点开始遍历，各自应用同一级数上限。画布与 SVG 导出共用追踪结果，灰显选区外的节点和边。调整深度只更新高亮图元属性。
- `domain_workbench` 按 Document 身份区分导入与重新布局：同文档提交仅替换画布，保留工具栏和侧栏 DOM、搜索状态与侧栏滚动，并恢复画布对象焦点；不变的详情数据不重绘，以保留异步布局期间的 IME 组合输入。跨文档导入继续清理原搜索状态。连接高亮模式与级数的变更只更新受影响的图元。
- Logic View（旧存档标识 `abc`）让输入输出自由就近分层，不固定输出行；通过独立 `AIG_ABC_GRAPHVIZ_POLICY` 将 Graphviz crossing-minimization multiplier 设为 0.25，约束深度重汇聚图的交叉优化成本；沿用 network-simplex 上限与 20 秒 Worker 超时。Standard 投影按规范化节点与输入槽编号生成 DOT，使几何与模型数组的排列顺序无关。

### Show Path 查询边界

装配入口向面板注入[路径草稿会话](../src/application/path_draft_session.js)，统一维护侧别、已应用查询身份、草稿代次和端点解析请求。编辑、清空、切换工作区或取消均能中止待确认的解析。已经进入 Apply 的查询独立运行，期间的草稿编辑留给下一次提交。路径面板和远程命令共享这些检查，STA 路径行只随来源、单位或侧别更新。

反馈可以使端点可达但距离未知。当前层结构反馈使用 `structural-cycle`，跨层已证明路径上的组合环使用 `combinational-cycle`。仅有环路时日志记为 `show-path.partial`，保留已证明的连接。实际命中绘制或搜索限额时仍记录具体限额原因。

Netlist 工作区 Worker 执行当前层和跨层 Show Path 查询。端点检索与按起点读取距离使用 [Show Path Worker](../src/app/show_path_worker.js)，保留按需查询语义。面板取消和前景取消共享同一操作生命周期。

[跨层端点枚举](../src/domains/netlist/hierarchy_endpoints.js)与层次树共享同源模块解析。完整路径沿匹配前缀遍历实际实例，保留转义名称中的斜杠。每次枚举受 2,000 个实例（含根）、深度 64 和 40 万个对象的上限约束。搜索末批携带未查完的原因与计数，活动读者记录一次 `show-path.find.partial`。交互搜索保留全部歧义候选，单值解析遇到歧义或预算不足分别返回 `show-path.ambiguous-endpoint` 或 `show-path.budget`。

本地跨层查询在 `cross_hierarchy_path.js` 中按双向搜索相遇点和有序途经点阶段确认端点连接，再由 `cross_hierarchy_path_projection.js` 分配画布身份。端点的 `reachable` 与 `reachabilityUnknown` 仅依赖搜索证据，`displayId` 则取决于实际绘出的对象。跨层结果与端点行标记 `distancesAvailable: false`，工作区 Worker 不为它们构造逐起点距离读取器。报告、复制、SVG 和远程命令按相同能力标记处理缺失级数。

`analysis/path_query.js` 在领域适配器提供的有向连通图上做多源正向、反向可达和拓扑动态规划。Netlist 保留 pin 身份，每穿过一个当前层级实例或表达式运算计一级，接线转换计零级。AIG 的反相属性及名称绑定保留在领域投影中。源图身份限定索引的生命周期，显式端点限定一次结果复用。每次查询从所选 Ends 或解析出的 Auto ends 反向计算各点到本次终点的最短和最长级数。查询提取路径成员并正向计算从起点到各点的级数，两种距离都先于 Focused 生成。布局使用真实可见成员与显示边界，结构分析仅使用可见的真实连接。

Netlist Show Path 通过 `infer/cell_connectivity.js` 的共享结构连接解析读取已解析的引脚方向和实际连接，不重新识别门名，也不使用命名置信度、`gateKind` 或逐输出功能依赖筛选路径。每个实例的有效输入均可连接到其有效输出，包括已知多输出单元、寄存器、黑盒和真实 module 实例；子模块内容不递归展开。输入和输出通过实例内部的线性规模 junction 连接，避免构造输入数乘输出数的边集。该结果表示当前层级的节点连通性，不承诺内部布尔可激活路径、内部逻辑深度、时钟周期或时延。功能推断与重收敛分析保留各自的语义边界。模块身份、显式类型/方向覆盖及配置的既有优先级仍由共享解析入口处理。路径查询派生索引与可见图，源 IR 由文档持有。替换库、配置或覆盖后，全图身份更新使路径索引失效。

未知功能、寄存器、黑盒及模块身份本身不截断 Show Path，也不使结果降为 `partial`。方向未知或歧义、inout、多驱动及实际未连接等无法解析的连接仍产生 `partial` 与具体诊断，不补造缺失连接；反馈环涉及的距离标为 unknown，不能伪装成精确的最长级数。结果的 `boundaryDiagnostics` 最多保留 `SHOW_PATH_POLICY.maximumBoundaryDiagnostics` 条，并以 `boundaryDiagnosticCount`、`boundaryDiagnosticsTruncated` 表示总量与截断。UI 和 SVG 使用共享纯文本格式器展示单元、类型、pin、原因与推断来源；`Unresolved logic boundaries` 保留这些连接诊断，与 Focused 的显示边界计数分开。`show-path.apply` 拥有者按查询聚合一次 warning，日志样本用 `inference` 保留来源类别以兼容既有脱敏器；错误仍通过 `details.error` 保留原异常，取消和过期查询不记录新画布的失败。

AIG Search-first 会话保留完整源索引，空显示图跳过 DOT 投影与 Graphviz 调用。会话的布局策略记录是否延迟全图布局，清空筛选和刷新时按该策略恢复。

不支持的连接表达式没有可用的结构引用，查询不会重新解析原文或猜边。已知目标逆锥中的这类输入缺口、已知起点下游的这类输出缺口，可以使尚未证明的端点连接标为 `reachabilityUnknown`；已证明的路径成员和级数仍保留。UI 与 SVG 显示连接未知，日志定位真实连接 pin。实际起点不可达的反馈分量仍可属于终点逆锥，但从起点计算级数只使用实际起点可达的子图，与逐起点报告保持一致。

`ViewSession.showPath` 独立于 Whole/Focused。候选工作区通过当前文档、会话和请求代次校验，渲染成功后提交查询和历史。Netlist Compare 左右侧分别持有端点。Netlist Golden v5 保存路径状态和连接投影，AIG 按图保存已提交的查询。恢复路径时核对来源指纹。

`domains/aig/path_endpoints.js` 在同一模型上复用端点表，查找独立于路径距离计算。节点与边合计超过 500 时，由 `app/aig_path_lookup.js` 分片构建和查找，切换图或输入可取消。路径、Focused 与画法竞争时，只允许当前请求提交。`domains/aig/empty_view.js` 同时提供画布说明和 SVG 导出限制。

`application/object_navigation.js` 协调页面和远程命令的目标定位。`domains/aig/navigation.js` 判断目标归属、是否需要展开及可见性。仅在当前图完成提交并满足目标条件时确认定位成功，区分范围阻止、取消、被取代和原始异常。

Netlist 默认以总线显示连接。`netlist_bus_projection.js` 在查询后、测量前合并连续通道，派生保留位序的抽头和汇合点，并将显示对象映射回源节点、边和信号区间。`netlist_bus_adapter_placement.js` 用同一套正交路由和几何校验尝试将汇合点贴近目标引脚，工作区在合法几何上绘制 Scene。Bits 使用同一份逻辑图的逐位端点，受连接细节预算约束。搜索、Inspector、Show Path 和时序查询使用源身份，通过投影映射定位画布。旧 Golden 的派生连接图元按当前测量重新参与布线。

报告展示由 `ui/show_path_report_model.js` 派生排序/筛选视图，`show_path_report_view.js` 持有局部选中项、筛选、排序及滚动窗口，`show_path_report.js` 负责安全文本格式化。这些状态不写入分析产物或 Session；虚拟滚动仅按动画帧更新有界行 DOM，排序/过滤只在相关输入变化时重算。行身份使用 endpoint key、实际对象 ID 和 display ID，保留多输出端点的区分。显示层不扩大分析端点预算；界面连续滚动，远程 `path report --page-number` 和 `ui page path-report` 保留每页 20 项的兼容接口，页内数据取当前排序/筛选结果。报告筛选、排序、滚动及复制失败由 Show Path UI 操作边界记录原异常和工作区归属；渲染失败时数据索引与可操作 DOM 必须保持同一版本。

查询编辑保留在 Navigator 的 Path 面板，Path information 则挂载到 `body` 下独立的原生 `<dialog>`，由 Show Path controller 管理打开、关闭及焦点恢复。报告默认使用宽表格和 36px 行高，说明、诊断和虚拟列表共用一个纵向滚动区；筛选、排序、选中项详情与页脚不另设滚动区。成功应用查询后打开报告，Close、Escape 或成功定位当前报告对象后关闭；`Edit query` 关闭报告并回到端点编辑。关闭不会清除查询，同一工作区和报告重开时保留本地浏览状态；工作区变化关闭旧报告，异步定位只允许关闭其发起时仍有效的报告，不能关闭后来重新打开的对话框。Single、Compare A/B 与 AIG 共用这套报告生命周期。

### 当前展示逻辑的结构分析

- `DomainFeature.analysisActivity` 提供可选的任务标题、阶段说明与部分结果诊断摘要。Netlist 和 AIG 各自选择可记录的统计字段，复用有界的重收敛计数和原因列表。`application/workspace_analysis.js` 管理任务生命周期和日志时机，沿用 `reconvergence.run` 与 `reconvergence.detail` 操作标识。未提供贡献的领域使用通用文案。
- 工作台同时保留对象引用和分析选区，Inspector 一次只解释一个目标。`app/netlist_structure_bridge` 按文档、会话、侧别、模块、实例路径及可见拓扑管理结果。Navigator 浏览侧和对象归属侧可不同。对象内容与结果详情使用独立挂载点，详情到达只更新并集。按边的分析 ID 计算可展示并集与见证的差集，保持原始集合、顺序及布线状态。
- `ui/analysis_display` 共享状态文案和命令分页边界。AIG 按当前面板输入决定是否更新列表，输入法组合时仅延后 Navigator 的提交。切换结果恢复对应列表的类别和位置，滚动、筛选和展开不调度布局。只在显式查看结果时打开 Inspector 抽屉，普通对象选择和后台完成均不改变抽屉状态。
- SVG、独立 SVG 和 Canvas 分别保留分析路径色和选区轮廓。Canvas 按可见物理段匹配叠加，沿用同一组路径与命中索引。AIG 端点文字与逻辑块标签使用同一空间索引，每个端点检查四个候选位置。没找到空位时保留角色、描边和详情，临时位置不写回几何。

Netlist 重收敛索引先按拓扑顺序处理可确定的节点。若仍有残余，则在残余图上用非递归强连通分量分析识别多节点环和自环。仅从证明用的索引中排除环内节点和与其相连的边，继续处理环外下游结构。保留 `partial` 和 `combinational-cycle`，不改动原图、画布或寄存器边界。

- `analysis/reconvergence`、`structure_index` 与 `structure_paths` 负责稳定邻接索引、有界候选筛选和两条内部节点不相交的见证路径。AIG 单独处理 XOR/XNOR/MUX 识别。Netlist 将活动模块或 Compare 一侧的可见真实节点投影为按输出 pin 区分的信号图，保留组合边界。隐藏分支不能构成见证，布线隐藏和 fanout hub 属于几何展示。预算、组合环和歧义会在受影响的结果中标为 `partial`。
- 各领域的 module Worker 持有该次作用域的索引，按需查询一对已找到端点的路径并集。`application/workspace_analysis.js` 将运行和详情任务绑定到文档、会话与当前逻辑范围，详情缓存最多 8 项。面板分析走后台通道，远程命令显式请求的分析走前景通道。改变可见拓扑会取消旧请求，等价范围的布局与视口操作可以复用结果。Worker 以有界结构传回异常和原因，操作拥有者将任务、作用域及恢复状态写入 Process Log。
- `app/aig_structure_bridge` 通过窄读写回调连接可选 DomainFeature 分析贡献、面板状态与 DOM 覆盖层；应用公共层不读取 AIG 模型。`structure_query / structure_presentation` 提供结果索引和展示描述；`ui/aig_structure_panels / aig_structure_canvas` 负责列表及增量高亮。标签分批挂载，点选只更新旧、新成员集合与根级淡化属性，开关标签不重建 SVG 或重新布局。
- Session 存档仅保存类别、筛选、分页、选中结果 ID、标签和淡化偏好。分析结果含版本、文档/源修订、策略指纹与覆盖诊断，只作为运行时 Artifact；恢复时重新分析后校验结果 ID。SVG 导出与画布使用同一领域展示描述，保留反相虚线。

## Provider 历史快照与映射比较

历史扩展契约见 [provider_snapshot_extension_v1.md](design/provider_snapshot_extension_v1.md)。
`ProviderClient` 通过注入 codec 协商可选只读方法，核心七方法不导入扩展。`provider_snapshot_loader`
仅消费真实历史 metadata 和指定 revision 的模块闭包；源 IR 不经文本生成或 Parser。
历史双侧获取与映射、布局和展示合并为一次前景活动。`provider_snapshot_compare` 拥有并发查询、取消、候选租约和失败日志。`provider_snapshot_workspace`
复用 WorkspaceExecution，在临时 canonical session 发布纯产物后释放临时 session/artifact。
安装前的失败保留原画布，安装后的展示/清理异常明确返回 committed partial，不释放已安装的新来源。

`compare_source_scope` 是瞬时来源绑定的唯一投影入口。Compare A/B 各自持有独立 DocumentEnvelope、
module library、sourceRevision/root/path，模块 canonical 名称不重命名。Client/租约只在用例闭包与
模块 WeakMap 中；`state.compare.sourceBindings` 只含不可变 document/scope，不进入 Session、Golden
或历史。历史与 source cache 只记录 scope/视图，源不可用时不降成同名的当前文档。
Single/Compare 的选区、Inspector、搜索、Pin、时序与 remote/SSE 都读取实际侧来源。
Pinned timing 缺失时不借用 Single，最新 revision 通知也不会使历史快照的有效时序失效。

`provider_snapshot_commands`/`provider_snapshot_view` 通过窄 workspace/identity port 装配旧工作区边界。
共享 presentation 接受候选 viewport/context，并在原 DOM/Host 可回滚的事务中提交双方 source 与 camera；
隐藏 Canvas 可用候选 viewport 预绘，安装后改读真实 mount。`compare_workspace_sources` 同时投影计算输入
与诊断上下文，避免同名双侧串文档；大设计仍先 Search-first，显式 Whole 或 Focused 才布局。
跨来源历史恢复回传完成 Promise，并等待末次查询/渲染的 receipt，不能提早宣布 committed。

`mapping_compare` 在原 Compare 统计上优先消费显式 0:N/N:0/1:N/N:M 映射，失效组回退稳定结构启发式；
不展开笛卡尔对应。五类角色经同一 ViewportHost 高亮接口进入 SVG/Canvas，独立 SVG 导出复制角色类与
固定离线 CSS，源 Scene/IR 不变。数值 Slack 只比较同 STA context 的两侧有效最差路径，不构成路径或形式等价证明。
只读 AI 工具设计与物理 DTO 是独立预留契约，当前逻辑渲染不导入物理属性。
