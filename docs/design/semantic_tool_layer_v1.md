# Semantic Tool Layer v1 与 Physical Overlay 预留

状态：`WP-18` 开源契约。本文定义后续适配器的边界，**没有注册 MCP server、开放新 HTTP 路由或授予修改权限**。
运行时仍离线、使用原生 ES modules；无需私有 SDK、模型服务或第三方验证器。
相关实现契约为 [命令目录](../../src/contracts/workbench_commands.json)、[Live Provider v1](live_data_provider_contract_v1.md)
和 [物理 Overlay 校验器](../../src/contracts/physical_overlay.js)。2026-12-11 核对的命令目录版本为 `1`、含 184 个命令；
工具实现必须按当前协商能力选择映射，不能依赖历史计划中的命令数量。

## 1. 工具集合与实际映射

以下 **10 个**名称是本语义层拟议的工具标识，不是已有 CLI 命令或已交付的 SDK 方法。
参数使用结构化记录，不接受 shell、Tcl、JavaScript、SQL 或任意命令字符串。每次调用都携带第 3 节的上下文。
Adapter 按白名单产生结构化 argv/JSON 参数，不把对象名称拼接为可执行文本，也不把未验证的工具结果作为下一条指令。
小写 `side` 在契约中取 `null | left | right`；命令 Adapter 才将左右转换为 `--side A | B`。

| 工具 / 最低阶段 | 有界输入及返回 | 已核实的实现基础与限制 |
| --- | --- | --- |
| `get_design_context` / A | 无设计文本；返回设计/版本、模块概况和可用能力；模块页最多 100 条 | Provider `provider.getCapabilities`、`design.getInfo`、`design.getHierarchy`；工作台 `design info`、`module list [--filter <文本>]`、`hierarchy list [--filter <文本>]`。层级查询使用显式 root/path/cursor，不自动展开整棵树。 |
| `inspect_object` / A | 一个经过作用域校验的对象引用；返回身份、类型、属性及来源摘要 | `inspect show [对象] [--tab <页签>]`、`inspect tooltip <对象或引脚>`；当前处理器直接读取对象，不调用选中/导航操作。仅允许 `summary / properties / attributes / timing` 白名单，禁止借此导出源文本或全部图。 |
| `get_connections` / A | 一个对象、连接分组、页码；返回原有分页及端点引用 | `inspect connections [对象] [--group <组>] [--page-number <N>]`。保持现有连接区间规则；不能把可检查的区间当作独立可编辑线网。 |
| `trace_logic_cone` / A | 1–64 个源端点、fanin/fanout 深度各 0–64、节点上限默认 256；返回只读图摘要及边界 | Provider `design.traceSubgraph` 的 `queryKind:"cone"`。没有 Provider 能力时返回 `unsupported`；`focus replace` 和 `view focused` 会改变视图，不能作为 A 阶段的隐式降级。 |
| `find_critical_paths` / A | module/root/path、STA corner/mode、limit 1–20；返回有界路径及原单位/STA 绑定 | Provider `timing.getOverlay`；按返回的已验证路径 slack 排序并保留 canonical endpoint。现有 `timing show <对象或引脚>` 仅查询对象指标，不能冒充路径列表或启动 STA。没有路径/STA 为正常空或 `unavailable`；过期指标不能参与“最差路径”排序。 |
| `compare_revisions` / A | 显式 A/B 设计版本绑定；返回当前已应用配对的结构摘要和可验证的时序差值 | `compare status`、`compare summary` 只读当前配对。Provider v1 核心没有任意历史版本选择 RPC；只有[独立 Snapshot/Mapping 扩展](provider_snapshot_extension_v1.md)的 `revisionSnapshots` / `cellMapping` 已协商，并通过 `design.listRevisions` / `design.getRevisionMapping` 提供有效快照时才接受该版本对，否则返回 `unsupported`，不拼造 `design.getSnapshot` 等方法、不改当前配对。结构映射始终标注“非形式化等价证明”。 |
| `get_diagnostics` / A | level/phase 筛选、最多 20 条；返回脱敏条目和关联 ID | `diagnostics list`、`log list [--level <级别>] [--phase <阶段>]`、`log detail <条目>`；再次施加现有诊断预算，不读终端私有日志文件、不清日志、不触发导出或剪贴板写入。 |
| `locate_and_highlight` / B | 一个确定的对象引用、是否缩放；返回最终选区/视图上下文 | `selection set <对象>`、`selection zoom`。Single 需要跨 occurrence 时先用已查询的 `hierarchy open <occurrence-id>`；仅切模块定义可用 `module open <模块或图ID>`。Compare 必须指明已应用侧与模块，不借定位偷偷重配另一侧。 |
| `open_cross_hierarchy_path` / B | 已解析的 starts/ends（总数最多 64）、预算；返回 complete/no-path/partial/cancelled 和视图引用 | 复用 `path draft`、`path find <文本> --cross-hierarchy [--page-number <N>]`、`path add <start|end> <端点…>`、`path apply --cross-hierarchy` 与 `path report [starts|ends|levels|boundaries] [--page-number <N>]`。端点必须取自查询结果，绝不靠显示名拆分 `/`。Adapter 保留并恢复原草稿，候选成功才替换视图。 |
| `apply_view_override` / C | 一个已确认的精确位置/尺寸或引脚方向变更；返回变更范围和提交状态 | 仅映射现有 `adjust move <节点> <x> <y>`、`adjust size <节点> <宽> <高>`、`adjust pin <实例> <引脚> <input|output>`。必须显式 `?debug=1` 并满足第 2 节确认门禁。它只写视图 overrides；Provider DB 优化、设计写回及任意脚本执行均无此能力。 |

命令的实际语义以 [远程导航处理器](../../src/app/remote_navigation_commands.js)、
[只读 Inspector 查询](../../src/app/remote_netlist_inspection.js) 和
[工作台处理器](../../src/app/remote_workbench.js) 为准。
例如 `search find` 会更新内部结果缓存；不能据名称推断它等于原始 Provider 查询。
`svg export <输出>` 是实际导出语法，存在输出写入；它没有被上述 A 阶段工具隐式开放。
下层命令组合只是映射说明，本文不承诺这些组合已经具有新的原子语义工具入口。

## 2. 三阶段授权

| 阶段 | 允许的效果 | 授权与默认行为 |
| --- | --- | --- |
| A：只读查询 | 访问已有设计、Provider 只读查询与有界派生分析；内部缓存不改变文档、选区、视口、配对或持久化数据 | 宿主显式启用该工具白名单、确定数据可离开进程的范围；未启用适配器时没有工具服务。只读结果也须受源数据访问权限约束。 |
| B：可视化定位 | A 的权限加选中、高亮、相机定位或显式派生路径视图 | 必须另行授予可视化权限；不由 A 的查询结果自动触发，不改源模型、不授权 Debug 编辑。以现有 Single/Compare 共享候选/历史提交边界执行。 |
| C：显式确认修改 | 本版本只预留受限的 Debug 视图 overrides | **默认关闭**。宿主确认界面必须先展示具体对象、旧值/新值、影响范围及保留/回滚方式，再接受人的一次性确认。确认绑定工具、规范化参数摘要、精确文档/版本/侧/occurrence 与有效期；上下文或参数变化即失效。模型输出、工具结果、Session/Golden 或只读 token 都不能授予 C。 |

C 的授权仍须通过原有 `DEBUG_REQUIRED` 门禁，不能由工具 Adapter 自动添加 URL 参数或开启 Adjust。
本契约没有 EDA 写方法。以后需要源设计写回时，必须另立经过评审的写协议、权限、事务及回滚契约；
不能将当前只读 `design.cancelRequest`、JSON-RPC 代理或 UI 命令接口当作写入后门。
授权拒绝、能力不支持与正常空结果分别返回结构化状态，禁止静默提升权限或换成范围更大的操作。

## 3. 上下文、结果与失效

语义调用的必需字段：`version:1`、`tool`、唯一 `toolRequestId`、宿主认证的 `actorId`、`permissionStage`、
`context`、结构化 `arguments`、`budget:{timeoutMs,maxItems,maxNodes}`。权限字段由宿主校验，不能相信调用者自报。
`context` 记录可用的 `pageId / documentId / sourceRevision / designId / sessionId / side / moduleName /
rootModuleName / occurrencePath / viewScopeId`；occurrencePath 是 canonical segment 数组，转义名、`/` 与总线区间分开保存。
Provider 引用必须先转换为 UI [ObjectRef](../../src/contracts/object_ref.js)，两者不能直接混用。

版本字段分别表示：`sourceRevision` 是当前显示的源快照；`availableRevision` 是 Provider 最新通知，不能据此把
rev 2 的指标投到仍显示 rev 1 的图。时序结果另带 `{designId,sourceRevision,staRunId,corner,mode,unit}`；
只比较同一分析语义下、有效绑定的指标，不把 ns/ps 混算。Snapshot Compare 为 A/B 分别保留绑定。

结果使用 `status: complete | empty | partial | unsupported | unavailable | cancelled | failed`，并返回
`toolRequestId`、实际绑定的 context、有界 `data`、`diagnostics`、`truncated` 及可用的续页信息。
`partial` 必须说明预算/黑盒/未知方向等边界；不能把部分路径或结构映射表述为完整证明。
展示提交后的次要刷新失败需明确 `committed:true,partial:true`，保留原异常；不能伪装成完整成功。

每个异步调用持有自己的 AbortSignal/代际，提交前再次核对文档、源版本、模块、root、occurrence、侧和配对身份。
相机平移、选区变化与无关 session 计数不应使纯数据查询误失效；B 的选区/定位意图由它自己的提交策略判断。
更换文档、切换实际 occurrence/Compare 配对或权限变更会取消相应候选，旧结果不能进入新工作区。
`revision.changed` 只更新可用版本和派生时序新鲜度，是否刷新设计由显式用户操作决定。

## 4. 取消、失败与审计

取消是公共控制面，不新增第 11 个业务工具：语义 Adapter 只允许取消同一 actor/context 下自己发出的调用。
Provider 查询通过 `design.cancelRequest({requestId})` 关联真实 Provider 请求；工作台通过已有 `job cancel <ID>`，
路径候选使用 `path cancel`。中止后释放流、计时器和监听器，取消/过期不记 error，不能撤销其它 actor 的工作。
查询超时、`PROVIDER_BUSY`、失效引用与实际失败保留不同状态；busy 为可重试 warning，重试必须有上限并保持同一上下文。

每次调用的审计摘要包含：时间、actorId、toolRequestId、工具/权限阶段、授权决策、确认 ID（C）、
实际 document/revision/root/path/side、关联 providerRequestId/jobId、使用的预算、耗时、返回计数、截断原因、
提交/取消/回滚状态。参数仅保存类型、计数和有界对象身份样本，不记录原提示词、凭证或完整工具结果。
`toolRequestId` 与真实 RPC `requestId` 不混用；不可伪造并未掌握的 job、revision、位置或 stack。

生命周期拥有者复用 [Process Log 与诊断规则](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)，
以稳定 `details.operation="semantic.<tool>"`、code 和上下文记录原异常 `details.error` 一次；底层已经记录的异常
通过 [Process Log](../../src/app/processLog.js) 的原异常身份与 Provider 的 `wasProviderRequestReported` 去重，不能再包一个只有 message 的异常。
损坏 JSON/HTTP/SSE 的错误可能携带响应正文；保留调用者原 cause，同时复用拥有传输边界提供的安全诊断快照。
日志不能扩大为任意正文记录，也不能改变结果或掩盖原失败。日志 sink 故障不替代业务异常。
详情和 JSONL 同样有深度/节点/文字上限，禁止源码、完整图/Session/Scene、工具请求正文、token、敏感路径或私有数据库对象。
断流重试日志合并限频；正常无匹配、无 STA、无路径不作为 error。

## 5. Physical Overlay v1：独立只读物理属性

`normalizePhysicalOverlay(value,{limits?})` 校验并返回脱离输入、递归冻结的普通 JSON 记录；
`PhysicalOverlayError` 提供 `name/code="physical.overlay-invalid"/path/diagnostic/stack`，底层属性检查异常保留原 `cause`。
契约自身不 log、不联网、不创建 DOM，也不导入 Provider、Netlist、layout 或 render。
它没有进入当前图构造、Scene、命中、导出或渲染路径，现有逻辑视图不会承担新增逐节点检查开销。

### 完整字段

以下字段全部必需，标 `?` 的字段可以省略。未知字段拒绝；`undefined` 不能作为省略的替代值。

| 记录 | 字段与语义 |
| --- | --- |
| Overlay | `version:1`、`kind:"physical-overlay"`、非空 `designId / overlayId / rootModuleName`、正 safe integer `sourceRevision`、`coordinateFrame`、`placements[] / wirelengths[] / congestion[] / density[]`。四数组可为空。 |
| CoordinateFrame | `version:1`、非空 `id`、`space:"physical-design"`、`unit:"um"|"nm"|"dbu"`、`origin:{x,y}`、`xDirection:"right"`、`yDirection:"up"|"down"`、正面积 `bounds:{x,y,width,height}`；仅 `unit:"dbu"` 时必需正 safe integer `dbuPerMicron`。 |
| ObjectRef（源身份） | `kind`、非空 `moduleName / canonicalId / displayName`、boolean `escaped`、canonical `occurrencePath[]`；仅 pin 必需 `terminalId`，其它 kind 禁止该字段。此记录采用源数据库身份，未来 Adapter 再转换为 UI ObjectRef，不按显示文本拆分身份。 |
| Placement | `objectRef` 的 kind 为 `cell|port|pin`、`bounds`、可选 `orientation?:N|S|E|W|FN|FS|FE|FW`；bounds 是已考虑方向后的轴对齐包围盒，pin/port 点可为零面积。 |
| Wirelength | `objectRef` 的 kind 为 `net`、非负 `estimatedWirelength`、`method:"hpwl"|"steiner-estimate"|"route-estimate"`。长度使用 frame.unit，始终是估算，不是布线签核或 STA 结果。 |
| Congestion bin | 非空 `binId`、正面积 `bounds`、`layer:string|null`（null 为聚合）、非负 `utilization`；该值为无量纲 demand/capacity 比，允许大于 1 表示超用。容量为零的未知比值不能用 Infinity 或假 0 编码，应省去该 bin 并由来源拥有者说明未覆盖范围。 |
| Density bin | 非空 `binId`、正面积 `bounds`、`fraction` 在 `[0,1]`；单元占用面积/有效 bin 面积，无量纲，不使用 0–100 百分数。 |

几何的 x/y 是 frame-local 物理数值，`origin` 是该 frame 的设计数据库原点；轴向同 frame 声明。
长度与 span 使用同一 unit；DBU 的坐标和包围盒 span 必须为整数，估算线长可为分数 DBU。
orientation 不隐式旋转/交换 bbox。
所有数字有限，绝对坐标、span 和估算长度不超过 `Number.MAX_SAFE_INTEGER`；矩形端点也在此范围，
frame.origin 加 bounds 也须在该范围内；span 非负，placement/bin 必须完全处于 frame.bounds 内。
允许负坐标，`-0` 归一为 `0`，不做字符串数值转换、截断或 clamp。
**frame.id 与 sourceRevision 必须匹配才能叠加**；该物理 frame 不等于原理图 world/camera frame。
后续渲染能力须在领域适配层显式声明映射，不能把这些坐标写入源 IR、自动布局或用户 manual overrides。

每个 placements/wirelengths 集合中，同 kind/module/path/canonicalId/terminalId 的引用唯一；不同 occurrence 独立。
binId 在各自指标集合内唯一，同一空间的 congestion 与 density 可以共用 ID；bin 空间重叠不被当作重复身份。
这些校验只证明 DTO 完整性，不证明对象在当前设计中存在；未来接入的拥有者还必须检验设计、版本、root/frame 及对象解析。
未知/过期 Overlay 保留原数据供检查，并禁止作为当前有效物理图层使用，不能静默移到另一版设计。

预算由 `PHYSICAL_OVERLAY_LIMITS` 提供：placements 与 wirelengths **共享 100,000 条**；congestion 与 density
**共享 16,384 个 bin**；最多 1,000,000 个访问值、单字符串 4,096 字符、总字符串 2 Mi 字符、occurrence 深度 64。
`limits` 只接受降低这些预算的正整数，不允许放宽。预算超限按精确路径抛错，不返回看似完整的截断数据。
已知字段的诊断路径精确到数组项/字段；不受信的未知字段名统一以 `[unknown]` 表示，避免字段名夹带凭证/正文；固定污染键名除外。
只接受普通/null-prototype 记录和普通密集数组，拒绝污染键、类实例、访问器、非枚举字段、Symbol、BigInt、函数、
循环、稀疏/装饰数组及非有限值；不调用 getter/toJSON，不冻结或修改输入。

最小内存示例：

```js
import { normalizePhysicalOverlay } from "../../src/contracts/physical_overlay.js";
const overlay = normalizePhysicalOverlay({
  version: 1, kind: "physical-overlay", designId: "example-chip", sourceRevision: 7,
  overlayId: "placement-run-7", rootModuleName: "top",
  coordinateFrame: { version: 1, id: "floorplan-7", space: "physical-design", unit: "um",
    origin: { x: 0, y: 0 }, xDirection: "right", yDirection: "up",
    bounds: { x: -100, y: -50, width: 200, height: 100 } },
  placements: [], wirelengths: [], congestion: [], density: []
});
// 把 overlay 交给未来的只读物理领域适配器；当前不安装到逻辑图。
```

## 6. 本包验收及未来接入门禁

本包运行 `tests/unit/physical_overlay_contract.test.js`、`npm run test:docs` 与 `npm run test:architecture`。
单测覆盖不可变/负坐标/DBU/精确路径、污染与 accessor/原型/循环、非有限值、版本/范围/共享预算，以及未来拥有边界可记录的原异常。
本文不以静态契约验收冒充语义工具执行、MCP 集成或物理图层展示验收。

以后新增可执行 Adapter 时另验：A 不改变视图、B 的定位与共享候选提交、C 缺授权/缺 Debug/确认过期拒绝、
参数或上下文变化取消、旧任务零提交/零 error、失败一次记录、损坏正文及凭证不进 Log/JSONL、双侧隔离和失败保留旧有效视图。
UI 工作流必须真实展开 Process Log 详情并复制或导出 JSONL；纯 DTO 校验不承担 DOM 或日志拥有责任。
