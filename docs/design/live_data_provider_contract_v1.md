# Live Data Provider Contract v1

本规范是 Phase 4 `WP-14` 的开源数据面契约。协议名为 `ngb-provider/1.0`，协商版本为 `1.0`。
v1.1 的按需加载、搜索与忙态是同一线协议上的可选能力，沿用原握手和只读约束。
Provider 只读访问设计数据库；取消请求仅停止查询。网表 DTO 不经过 Verilog 文本生成或 Parser。
本文定义接口与校验边界；启动器代理、ProviderClient、DTO→IR、Mock 和时序刷新由各自拥有边界实现。

## 1. 责任与传输边界

数据流保持 `Provider DTO → Netlist IR → analysis → layout → Scene → render → UI`。
启动器只转发数据，不解析网表。DTO 校验器不布局、不推断方向、不折叠 alias、不构造 DOM，也不记录日志。
通过校验的数据仍须由 Netlist Adapter 转换，不能直接冒充既有 `Module`、`ObjectRef` 或 `DocumentEnvelope`。

JSON-RPC 2.0 数据面使用 UTF-8 JSON；浏览器调用同源 `/api/provider/rpc`，代理转至本机 Provider。
事件由 `/api/provider/events` 转发 SSE。Provider URL 仅允许 `http://127.0.0.1:<port>` 或
`http://[::1]:<port>`；拒绝域名、外部地址、重定向绕过和 URL 凭证。
会话鉴权与回环来源检查由代理拥有。Provider token 从 `NGB_PROVIDER_TOKEN` 或受控文件描述符读取，
不能出现在命令行、URL、浏览器配置、Process Log 或 JSONL；上游使用 `Authorization: Bearer …`。
这些传输限制属于 `WP-15`，本纯契约模块不建立连接。

## 2. 完整 JSON Schema 与本地 API

规范的完整 Draft 2020-12 JSON Schema 注册表随源码发布于
[`src/contracts/data_provider.js`](../../src/contracts/data_provider.js) 的 `PROVIDER_SCHEMAS`。
它包含以下全部入口，且对象递归冻结；无须联网访问 `$schema` URL 或安装验证器：

| Schema 指针 | 定义 |
| --- | --- |
| `#/$defs/<name>` | 下文全部实体、信号、图、时序与错误 DTO |
| `#/params/<method>` | 方法参数，未声明字段全部拒绝 |
| `#/requests/<method>` | 完整 `{jsonrpc,id,method,params}` JSON-RPC 请求 |
| `#/results/<method>` | 成功结果 |
| `#/responses/<method>` | 完整成功或错误响应，严格二选一 |
| `#/events/revision.changed` | 可选 SSE 的 JSON data |
| `#/events/provider.state` | 可选 SSE 的忙态或空闲状态 |

例如独立 Adapter 的标准 Schema 工具可选取完整请求入口（JSON Pointer 中 `/` 按通常规则编码）：

```js
import { PROVIDER_SCHEMAS } from "../../src/contracts/data_provider.js";
const schema = {
  $schema: PROVIDER_SCHEMAS.$schema,
  $defs: PROVIDER_SCHEMAS.$defs,
  ...PROVIDER_SCHEMAS.requests["design.getModuleGraph"]
};
// 把 schema 交给已有 Draft 2020-12 验证器即可；NGB 自身没有这个依赖。
```

Schema 表达结构校验；下文跨字段的位宽、声明引用、唯一身份、版本一致性规则也属于规范，
由运行期校验器额外执行。独立实现不能仅验证 Schema 后忽略这些语义约束。

| 导出 API | 输入与输出 |
| --- | --- |
| `normalizeProviderParams(method, value)` | 校验参数，返回冻结、脱离输入的 JSON 快照 |
| `normalizeProviderResult(method, value)` | 校验成功结果及图语义，返回冻结快照 |
| `normalizeProviderRequest(value)` | 校验完整请求及其方法对应参数 |
| `normalizeProviderResponse(method, value)` | 校验完整响应、对应结果语义或 Provider 错误码配对 |
| `normalizeProviderEvent(value)` | 校验 `revision.changed` 或 `provider.state` 事件 |
| `ProviderDtoError` | `name`、`code="provider.invalid-dto"`、精确 `path`、有界 `diagnostic`、原始 `stack` |
| `PROVIDER_METHODS`、`PROVIDER_LIMITS`、`PROVIDER_ERROR_CODES` | 冻结的方法列表、预算和错误码表 |

“归一化”只创建安全、不可变的 JSON 副本，不进行字符串/数字/布尔强制转换，不丢弃未知字段，
不补造 canonical 身份，不排序或展开位连接。输入对象本身不会被冻结或改写。
下游再次请求校验同一方法时可复用本校验器已验证并递归冻结的结果，包括 trace 内的模块图。
外部冻结对象、结构化克隆和其他方法的结果均须重新校验。
输入可以是普通对象或 null-prototype 记录；函数、undefined、BigInt、Symbol、非有限数、类实例、
accessor、非枚举字段、稀疏数组与循环均拒绝。任意深度的属性键 `__proto__`、`constructor`、`prototype`
均拒绝；同名字符串作为 **canonicalId 的值**仍是合法标识符。

调用者收到的 `ProviderDtoError.path` 保持精确；传输日志中的不受信未知属性名以 `[unknown]` 代替，
避免响应把 token 或原文放进 JSON 键名后，经异常 message/stack/diagnostic 再次进入 Log/JSONL。
安全诊断仍关联同一原异常身份；外层重抛不会恢复这些正文片段，原始 cause 和错误路径不被改写。

## 3. 公共类型与预算

下表为完整字段表的类型记法：`T?` 表示可选字段，`T|null` 表示字段必填但允许 null；
其余所有列出的字段必填。所有实体字段名严格封闭，不接受额外属性。
`Id` 是 1–65,536 字符的字符串，不从其显示格式推断层级、转义或选位。
`Revision` 为 `1..Number.MAX_SAFE_INTEGER` 的安全整数，不能为 0、浮点数或数字字符串。
计数为非负安全整数。`RequestId` 为 1–256 字符字符串或正安全整数。

| 类型 / `$defs` | 完整字段与语义 |
| --- | --- |
| `Identity`（在命名实体内展开） | `canonicalId:Id, displayName:Id, escaped:boolean` |
| `OccurrencePath` | `Id[]`，最多 64 个 canonical instance 分量；顶层为 `[]`，路径分量中的 `/` 是标识符内容，不再拆分 |
| `range` | `{msb:safeInteger,lsb:safeInteger}`；保留正序、逆序、负下标和非零起点 |
| `signalSpan` | `{signalId:Id,left:safeInteger,right:safeInteger}`；有序闭区间，宽度为 `abs(left-right)+1` |
| `parameter` | `Identity + {value:string|finiteNumber|boolean}`；值为已绑定参数或原始常量拼写，校验器不执行表达式 |
| `ParameterBinding` | `parameter[]`，最多 4,096 项；同一列表 canonicalId 唯一 |
| `Direction` | `input|output|inout|unknown`；unknown 是正常黑盒数据，不在契约层猜测 |
| `objectRef` | `Identity + {kind:module|cell|port|net|pin,moduleName:Id,occurrencePath:OccurrencePath,signalSpan:signalSpan|null,terminalId:Id?}` |
| `diagnostic` | `{severity:info|warning|error,code:string≤256,message:string≤4096,objectId:Id?,fieldPath:string≤1024?}` |

向量宽度上限为 65,536；上下标必须是安全整数，差值溢出或宽度超限直接拒绝。
`signalSpan` 的顺序是实际连接位序，不能从 canonicalId 中的方括号重建它；反向位序也不自动翻转。
scalar 的 `range`、`signalSpan` 都为 null。单 bit **vector** 可用 `{msb:0,lsb:0}`，与 scalar 保持区别。
声明上的非 null span 必须指向自身 canonicalId 且位于声明范围内。
对象引用中的 span 可表示 pin/port 关联的底层信号；是否存在该信号由查询/Adapter 拥有边界核验。

`PROVIDER_LIMITS` 是运行期硬上限：

| 项目 | 上限 |
| --- | --- |
| 代理单次响应 | 32 MiB；由传输边界按实际字节强制执行 |
| 单份 JSON 的值节点 / 嵌套深度 | 1,000,000 / 64 |
| 单个字符串 / 总键值文本 | 65,536 / 8,388,608 UTF-16 code units |
| 单个普通数组 / 普通实体列表 | 200,000 / 100,000 |
| 模块 pin 数 / 参数数 / diagnostics 数 | 每 cell 65,536 / 每 binding 4,096 / 每图 1,000 |
| concat 项数 / cone roots / path starts、ends / ordered checkpoints | 4,096 / 64 / 各 64 / 32 |
| occurrence 层数 / hierarchy depth / cone depth | 64 / 64 / 0–64 |
| trace 请求 maxNodes / 返回 cell+port 节点 | 1–50,000 / 最多 50,000 |

Provider 可在能力协商中声明更小的 `maxNodes/maxDepth/maxResponseBytes`。客户端同时遵守服务端上限与本地上限。
文本预算不等于字节预算，不能用前者代替代理 32 MiB 限制。任何查询均不得先逐位展开再检查预算。

## 4. JSON-RPC 格式、协商与错误

请求必须含 `{jsonrpc:"2.0",id:RequestId,method:<已知方法>,params:<对应参数>}`。
不接受 batch、null request id 或无 id 通知。成功响应为 `{jsonrpc:"2.0",id:RequestId,result:<对应结果>}`；
失败响应为 `{jsonrpc:"2.0",id:RequestId|null,error:<error>}`。`result` 与 `error` 不能共存。
客户端负责关联响应 id、当前 document/revision/request 以及 superseded/cancelled 状态；无状态 DTO 校验器不代替请求管理。

连接先调用 `provider.getCapabilities`，同时匹配 `protocol="ngb-provider/1.0"`、`protocolVersion="1.0"`、`readOnly=true`。
不能接受更高主版本或静默接受可写 Provider。未知 capability 名可保留并忽略，不能据此开放未实现方法。
然后调用 `design.getInfo` 创建文档身份。`designId` 在设计生命周期内稳定，`sourceRevision` 随每次设计变更严格递增。
所有读取绑定显式 revision；无法提供该版本应返回 `STALE_REVISION`，不能回送新版本数据冒充请求版本。

`error` 的两种完整结构：

```text
标准 JSON-RPC 错误：{code:-32700|-32600|-32601|-32602|-32603,message:string≤4096}
Provider 错误：    {code:<下表数字>,message:string≤4096,
                    data:{code:<下表符号>,retryAfterMs:integer(0..60000)?}}
```

| `data.code` | `error.code` | 语义与消费方式 |
| --- | --- | --- |
| `PROVIDER_UNREACHABLE` | -32001 | 上游不可用；保留旧画布，可重试 |
| `PROVIDER_TIMEOUT` | -32002 | 本次查询超时；取消上游并保留旧画布 |
| `PROVIDER_BUSY` | -32003 | 单线程工具写锁/优化 pass 占用；warning，可使用 retryAfterMs 后显式重试 |
| `PROVIDER_UNAUTHORIZED` | -32004 | 凭证无效；不能回显 token |
| `STALE_REVISION` | -32005 | 请求版本不可用；提示刷新，不能自动混用时序 |
| `OBJECT_NOT_FOUND` | -32006 | canonical 对象不在请求版本或作用域 |
| `BUDGET_EXCEEDED` | -32007 | 无法在预算内交付合法结果；若已有合法部分结果则返回 `truncated=true` 而非该错误 |
| `CANCELLED` | -32008 | 正常取消；不记 error |

数字与符号码必须一一匹配。错误消息是可公开的有界说明，不能夹带凭证、设计原文、完整对象或私有 SDK 堆栈。
本地传输异常由拥有请求的边界保留原始 exception/cause；不得用上游公开 error.message 替换本地原异常。

## 5. 七个核心方法与可选订阅、搜索

以下字段表与 `PROVIDER_SCHEMAS.params/results` 一一对应。读方法返回正常空结果不视为错误。

### 5.1 `provider.getCapabilities`

参数 `{}`。

首次桌面启动 `gui_start -hierarchy` 时，浏览器可先于目录就绪连接。受管服务等待目录 10 秒仍未就绪时返回 `PROVIDER_BUSY` 和 `retryAfterMs:250`，避免单次 RPC 超过 15 秒。仅在初次打开的能力协商中，客户端按 1 至 1000 ms 的有效退避提示最多重试两次，复用导入活动及其取消信号。每次 busy 保留独立请求编号和警告。显式刷新和其他查询不自动重试。

结果 `{protocol:"ngb-provider/1.0",protocolVersion:"1.0",providerName:string≤256,
capabilities:string≤256[],readOnly:true,limits:{maxNodes:positiveInteger≤100000,
maxDepth:positiveInteger≤64,maxResponseBytes:positiveInteger≤33554432}}`。
可选 `timingContexts:[{corner:Id,mode:Id,unit:s|ns|ps|fs}]` 最多 64 项，顺序由 Provider 指定。
客户端初次使用首项；旧 Provider 未声明时使用命名的 `default/default`，不会从数值猜测单位或分析角。
capabilities 最多 64 项且不得重复；例如 `hierarchy,moduleGraph,traceCone,tracePath,timing,revisionEvents`。
历史快照能力见第 7 节。以下能力名分别协商，旧 Provider 可以全部省略。

| 能力 | 行为 |
| --- | --- |
| `lazyModuleGraph` | 支持按 occurrence 查询层次和单模块图，首次只读取顶层目录 |
| `searchObjects` | 支持第 5.9 节的服务端搜索与取消 |
| `providerStateEvents` | 在订阅流中发送第 5.8 节的忙态和空闲事件 |

层级、模块图、trace 和时序请求/结果均可携带 `rootModuleName:Id`。它是独立的 canonical 根定义名，
不能从 occurrence path 的分隔符推断。新客户端在 occurrence 查询时显式提供，Provider 必须原样回应；
trace 的外层结果与 `module.rootModuleName` 必须一致。同名模块/相同路径位于不同 top 下时不可复用数据。
旧未声明该字段的模块定义快照仍可导入；显式请求根的响应缺失/不符则拒绝，不能静默退回其他根。

### 5.2 `design.getInfo`

参数 `{}`。

结果 `{designId:Id,sourceRevision:Revision,topModules:Id[],moduleCount:positiveInteger,updatedAt:RFC3339}`。
topModules 为不重复的 canonical 模块名，至少一项；moduleCount 必须包含所有 topModules。
updatedAt 使用带 `Z` 或显式时区偏移的 RFC 3339 时间，不用客户端本地时间推断版本新鲜度。

### 5.3 `design.getHierarchy`

参数 `{designId:Id,revision:Revision,parentOccurrencePath:OccurrencePath,depth:integer(1..64),
limit:integer(1..100000),cursor:string≤4096|null}`。

结果 `{designId:Id,sourceRevision:Revision,nodes:hierarchyNode[],truncated:boolean,nextCursor:string≤4096|null}`。

`hierarchyNode = Identity + {moduleName:Id,canonicalPath:OccurrencePath,childCount:count,leafCount:count,
isCycle:boolean,parameterBinding:ParameterBinding}`。
canonicalPath 是从当前设计根开始的完整 occurrence，返回页内唯一；不依赖 displayName 拼路径。
truncated=false 时 nextCursor 必须为 null；预算截断且不可续页可返回 truncated=true,nextCursor=null。
客户端只请求展开的节点，不能为了绘制树先取全图。

声明 `lazyModuleGraph`，或声明 `hierarchy` 且 `moduleCount > 64` 时，客户端在握手和读取设计信息后
只请求首个顶层模块的 `depth=1`、`limit=100` 首屏目录。不可变文档保存顶层与已知子模块的
`hydrated:false` 占位项，不能把空 cells 解释成已知空模块。订阅和自动时序在安装后独立运行。
小型旧 Provider 保留原先有界的整批加载路径。树视图最多保留 2,000 个节点，后续页使用原始游标。

### 5.4 `design.getModuleGraph`

参数 `{designId:Id,revision:Revision,moduleName:Id,occurrencePath:OccurrencePath,includeLeafCells:boolean}`。
includeLeafCells=false 用于层次摘要，只省略 leaf cells 及与被省略 cell 关联的连接，不制造悬空 cellId/pinId。
显式打开 Whole 时才为该模块请求 `includeLeafCells=true`。按需模块缓存用 designId、revision、
rootModuleName、moduleName、occurrencePath 和 includeLeafCells 作为键，最多保留 16 项或
100,000 个声明、pin、赋值对象。按最近访问顺序淘汰非当前模块。单个超预算模块可以展示一次，缓存不收录。

结果为 `$defs/moduleGraph`：

| 字段 / 类型 | 完整含义 |
| --- | --- |
| `Identity` | canonicalId 为模块定义/参数特化模块的 canonical 名，与 moduleName 参数匹配 |
| `designId:Id,sourceRevision:Revision,occurrencePath:OccurrencePath` | 明确响应作用域与版本 |
| `parameterBinding:ParameterBinding` | 本次 occurrence 的已绑定参数 |
| `ports:port[]` | `Identity + {direction:Direction,range:range|null,signalSpan:signalSpan|null}`；数组保留声明/接口顺序 |
| `nets:net[]` | `Identity + {range:range|null,signalSpan:signalSpan|null,declaredKind:wire|tri|reg|logic|implicit|port?}` |
| `cells:cell[]` | `Identity + {type:Id,isHinst:boolean,moduleName:Id|null,parameterBinding:ParameterBinding,pins:pin[],blackbox:boolean?}` |
| `pin` | `Identity + {direction:Direction,range:range|null}`；canonicalId 为 cell 局部形式 pin 名，不能使用显示槽名 |
| `connections:connection[]` | `{cellId:Id,pinId:Id,signal:signal|null}`；每个 cell/pin 最多一项，null 表示显式未连接 |
| `assigns:assign[]` | `Identity + {lhs:lvalue,rhs:signal}`；保留 alias 与结构连接，不在 DTO 层合并 |
| `diagnostics:diagnostic[]` | 有界结构化诊断；空数组合法 |

`port`、`net`、`cell` 可选 `sourceRef:objectRef`，用于跨层 trace 派生图。图内 `canonicalId` 仍是本次 ROI
的唯一连接键；`sourceRef` 独立携带真实源对象的 canonical ID、moduleName、完整 occurrencePath、escaped 和位段。
同一 `buf0` 位于 `u0` 与 `u1` 时必须以两条显式 sourceRef 区分，客户端不能拆分图内 ID 或显示标签来猜路径。
sourceRef.kind 必须与声明一致，不能带 terminalId；cell 的 signalSpan 必须为 null。
源对象实际存在性和根路径解析由持有源模块库的领域边界校验。普通模块图不带 sourceRef 时保持原行为。
当前 ROI 选区端口只接受 whole-object sourceRef；非 null sourceRef.signalSpan 或带该引用的派生 bit 节点
返回 `provider.unsupported-source-span` warning 并保留旧视图，避免现有 UI ObjectRef 静默丢掉位段。
这是 UI 选区边界限制；trace 请求中已有的 typed signalSpan 查询仍受支持。

同类命名列表、同一 cell 内 pins/bindings 与模块 binding 的 canonicalId 必须唯一。
port 与 net 可共享 canonicalId，表示同一信号，但 escaped 与 range 必须一致；不同 JSON 属性顺序不影响一致性。
isHinst=true 必须有非 null moduleName；未知 leaf cell、blackbox 和 unknown pin 方向仍是合法数据。
connection 必须引用本图已声明的 cell/pin；signal reference 必须存在于本图 ports/nets。
Provider 在返回部分图时保留必要的边界端口/信号声明与显式 boundaries，不能靠未知引用假装完整。

信号完整联合类型（`$defs/signal`）：

```text
reference = {kind:"reference",canonicalId:Id,displayName:Id,escaped:boolean,signalSpan:signalSpan|null}
constant  = {kind:"constant",bits:/^[01xz]+$/}             // 每字符一位，保留四态和前导零
concat    = {kind:"concat",items:signal[1..4096]}           // 从左到右为连接位序
repeat    = {kind:"repeat",count:integer(1..65536),item:signal}
signal    = reference | constant | concat | repeat
lvalue    = reference | {kind:"concat",items:lvalue[1..4096]}
```

reference.escaped 必须匹配声明；非 null signalSpan.signalId 必须等于 reference.canonicalId，且两端位于声明范围内。
scalar 不接受 packed selector。裸 vector reference 的宽度来自声明；concat 求和、repeat 求积并在展开前检查 65,536 位预算。
左右端宽度不同保留源语义，由 Adapter/连接解析层按既有规则处理扩展/截断，不在校验器猜测补位。

例：下列信号保留 1 位常量、正向/反向选择及转义标量的独立身份，最终位序不能从显示名重建：

```json
{
  "kind": "concat",
  "items": [
    {"kind":"constant","bits":"0"},
    {"kind":"reference","canonicalId":"a","displayName":"a","escaped":false,
     "signalSpan":{"signalId":"a","left":3,"right":1}},
    {"kind":"reference","canonicalId":"reg[3:0]","displayName":"\\reg[3:0] ","escaped":true,"signalSpan":null},
    {"kind":"constant","bits":"z"}
  ]
}
```

### 5.5 `design.traceSubgraph`

cone 参数 `{designId:Id,revision:Revision,moduleName:Id,occurrencePath:OccurrencePath,queryKind:"cone",
roots:objectRef[1..64],faninDepth:integer(0..64),fanoutDepth:integer(0..64),crossHierarchy:boolean,
maxNodes:integer(1..50000),requestId:RequestId}`。

path 参数 `{designId:Id,revision:Revision,moduleName:Id,occurrencePath:OccurrencePath,queryKind:"path",
starts:objectRef[1..64],ends:objectRef[1..64],through?:objectRef[0..32],crossHierarchy:boolean,maxNodes:integer(1..50000),requestId:RequestId}`。
两种参数不能混用 roots/starts/ends；graph walk 必须有界，不能按设计规模无限重试。

非空 `through` 仅在 capability 包含 `traceOrderedPath` 时发送，按列表顺序经过每个 typed checkpoint。
普通无 checkpoint 请求不增加此字段。客户端不得删除、重排中间点或把无能力的 Provider 当作已支持；
不支持时保留旧视图并报告 `provider.unsupported-query` warning。Adapter 也必须明确拒绝不支持的非空
`through`，不能静默忽略。整个查询只有一个 `requestId`、同一版本、同一全局 `maxNodes`/walk budget，
并由同一 `design.cancelRequest` 取消；不能分段放大预算或把缺少任一段的结果伪装成完整路径。

结果 `{designId:Id,sourceRevision:Revision,module:moduleGraph,boundaries:boundary[],truncated:boolean}`。
`boundary={objectRef:objectRef,reason:budget|blackbox|unconnected|cycle|unsupported}`。
内层 module 与外层 designId/sourceRevision 必须一致；返回 cell+port 总数不超过硬上限及请求 maxNodes。
校验器强制硬上限，ProviderClient 另核对本次请求较小的 maxNodes、query 作用域和版本。
无路径/无根可达对象允许合法空图；crossHierarchy 的对象身份仍保留各自 moduleName/occurrencePath。

懒加载文档中的规范 Focused 根与 Show Path 端点直接提交给 `design.traceSubgraph`。
完整引用包含模块和 occurrence，无需请求整模块或先在 Worker 中解析一次全图。
仅有实例路径与局部名称时，可通过父节点的有界目录页解析模块名。局部返回身份必须属于请求 scope，
跨层引用必须位于请求 occurrence 下方，cone 必须包含请求的根。查询成功后才在 Worker 处理局部 IR，
切换视图前保留当前画布。刷新设计时用同一查询在新 revision 重新取数，不复用旧图冒充新版本。

### 5.6 `timing.getOverlay`

参数 `{designId:Id,revision:Revision,moduleName:Id,occurrencePath:OccurrencePath,
scope:"module"|"occurrence",corner:Id,mode:Id}`。

结果 `{designId:Id,sourceRevision:Revision,moduleName:Id,occurrencePath:OccurrencePath,
staRunId:Id,corner:Id,mode:Id,unit:"s"|"ns"|"ps"|"fs",records:timingRecord[],paths:timingPath[]}`。

`timingRecord={objectRef:objectRef,slack:finiteNumber?,arrival:finiteNumber?,required:finiteNumber?,
slew:finiteNumber?,capacitance:finiteNumber?}`，至少有一个 metric。
`timingPath=Identity+{start:objectRef,end:objectRef,slack:finiteNumber,points:timingRecord[]}`。
所有时间值使用 unit；capacitance 为 farad。corner/mode/staRunId 均不可缺省或用旧快照补齐。
revision 不匹配的旧 overlay 不能静默显示为当前时序：后续 freshness 边界标示 Stale、禁用误导性高亮，
记录 warning，直到取得同版本快照。

层次网表的后台分析依赖 `providerStateEvents`。分析期间，合法范围的请求返回
`staRunId="pending"`、空 `records` 和空 `paths`，保留请求的设计、版本、根模块、实例路径与分析上下文。
此标识保留给等待状态。客户端保留当前视图，收到 `hierarchy.timing` 的 `idle` 后仅重取仍在等待且
仍可见的范围。就绪事件早于等待响应时补取一次。若仍返回等待标识，结束活动提示并保留等待范围，
后续就绪事件或重新连上事件流时再核对该范围。两侧比较独立处理，手动导入的报告优先。
分析完成后使用真实运行标识，即使请求范围内没有
受约束的引脚。未绑定实际实例的子模块定义无法代表某次实例化的时序，须沿顶层实例路径查询。
分析失败后，时序请求返回 `PROVIDER_UNREACHABLE`。

### 5.7 `design.cancelRequest`

参数 `{requestId:RequestId}`，结果 `{cancelled:boolean}`。同一请求重复取消是安全操作；
已结束或不存在的 requestId 可返回 cancelled=false。网络 Abort 必须联动此方法，并在本地阻止迟到结果提交。
取消只影响调用方会话中的对应查询，不停止 EDA 优化 pass、不修改设计。

### 5.8 `events.subscribe`（可选）

参数 `{designId:Id,sinceRevision:nonnegativeSafeInteger}`；0 表示从当前可用基线开始。
结果 `{subscribed:true,designId:Id,sourceRevision:Revision}`，表示建立订阅上下文，随后由 SSE 传送事件。
仅在声明 `revisionEvents` 或 `providerStateEvents` 时使用此接口。两者均缺失时继续显式刷新。

SSE `event: revision.changed` 的完整 JSON data：

```text
{type:"revision.changed",eventId:positiveSafeInteger,designId:Id,newRevision:Revision,
 changeSummary:string≤4096?,cellMappingAvailable:boolean?}
```

SSE `id` 与 eventId 相同；设计变更时 newRevision 单调递增，eventId 在订阅会话内单调递增。
接收边界负责 Last-Event-ID 恢复、去重、缺口提示与会话隔离；单条 DTO 校验不持有这些状态。
changeSummary 只允许有界计数/类别说明，不能含网表原文或完整 mapping。
旧版本事件不能直接替换当前画布；先标记新 revision 可用与旧时序 stale，再由用户刷新或发起 Compare。

声明 `providerStateEvents` 后，SSE `event: provider.state` 的 JSON data 为

```text
{type:"provider.state",eventId:positiveSafeInteger,designId:Id,state:"busy"|"idle",
 operation?:string(1..128),retryAfterMs?:integer(0..60000)}
```

两类事件共用单调递增的 eventId。状态事件不改变版本，不能清除已见 revision。
普通综合 pass 的忙态提示只写状态栏。写锁期间无法查询时立即返回 `PROVIDER_BUSY`，保留原画布、时序与选区。
支持旧快照读取的来源仍可交付请求版本。提交新版本时单独发送 `revision.changed`，结束后发送 `idle`。

从原始层次网表启动的只读 Provider 在同一版本上分别发送 `operation="hierarchy.index"` 和
`operation="hierarchy.timing"` 的 `busy` 与 `idle`。两项任务并行执行，未配置约束时仅发送索引状态。
这些状态仅作用于对应任务，层次目录与 Overview 可以在完整索引和时序就绪前读取。工作台在空闲时借用画布加载框显示后台等待，先显示索引，再显示仍在进行的时序准备。断流、失败、切换版本或释放来源时停止该提示。断流后保留等待中的作用域，以便重连收到就绪事件时重新核对。
订阅或重连时按事件编号重放各任务当前状态。失败以 `state="idle"` 和带 `.failed` 后缀的操作名
（`hierarchy.index.failed` 或 `hierarchy.timing.failed`）结束。索引失败会同时阻止依赖它的时序查询，
时序失败仍可查询已完成的网表索引。客户端记录对应的后台错误并保留可用视图。

### 5.9 `design.searchObjects`（可选）

仅在声明 `searchObjects` 后调用。查询按 revision 绑定，游标为不透明字符串。首次请求传 `cursor:null`。

```text
参数 {designId:Id,revision:Revision,rootModuleName?:Id,occurrencePath?:OccurrencePath,
      query:string(1..256),kinds?:SearchKind[1..4],limit:integer(1..200),cursor:string≤4096|null,requestId:RequestId}
结果 {designId:Id,sourceRevision:Revision,rootModuleName?:Id,items:searchHit[0..200],
      truncated:boolean,nextCursor:string≤4096|null}
SearchKind = "module" | "cell" | "port" | "net"
searchHit = Identity + {kind:SearchKind,moduleName:Id,occurrencePath:OccurrencePath,signalSpan:signalSpan|null,
                       cellType?:Id,childCount?:count}
```

kinds 不得重复。每页条目不超过 limit，同一模块、路径、类型、canonicalId 与位段的组合不可重复。
若响应包含根名，必须和所请求的根名相符。返回项应匹配请求类型与 occurrence 前缀。
非空 nextCursor 只允许用于有记录、可继续的部分页，且必须推进。合法截断但无法续页时返回
`truncated=true,nextCursor=null`。浏览器按页展示，选择命中时使用规范身份，不能解析显示名猜测路径。
新查询、关闭搜索或切换来源会使旧结果失效。取消消息中的 requestId 必须与对应搜索请求完全相同。

## 6. 失败记录与验证

契约错误示例：`ProviderDtoError.path="$.result.cells[0].escaped"`，
`diagnostic={code:"provider.invalid-dto",fieldPath:<同一字段路径>,reason:<固定结构原因>}`。
异常消息不包含被拒绝的值或完整 DTO；字段路径对恶意超长属性名有界截断，正常字段路径保持精确。
校验器不拥有异步操作，故只保留异常并抛出；ProviderClient/用例边界用 `details.error` 记录原异常一次，
包含 `operation="provider.request"`、request/document/revision/view 作用域与保留旧画布的结果。
日志继续经过既有 sanitizer，不能给日志附加原始请求、结果、token 或整个 graph。
busy/stale/合法部分结果是 warning，正常空图/主动取消/过期响应不产生 error；日志接收失败不得遮蔽原异常。
忙态使用 `provider.request` 与 `provider.busy`，可记录 retryAfterMs 和关联的 commandRequestId。
水合或搜索超预算分别归入 `provider.hydrate`、`provider.search`，诊断码为 `provider.budget-exceeded`。
合法但无法继续的搜索页记录 `provider.search-truncated`。暂存意图中的失效目标归入
`workbench.intent` 和 `OBJECT_NOT_FOUND`，不改动当前视图。

聚焦验证命令：

```sh
node --test tests/unit/data_provider_contract.test.js tests/unit/provider_lazy_loader.test.js tests/unit/mock_1m_provider.test.js
```

单测覆盖全部方法的 params/result/完整 JSON-RPC、不可变副本、版本协商、escaped 标量与 vector、
切片/拼接/重复/四态常量、参数、多实例局部身份、合法空图、非法引用与重复身份、位宽和 JSON 预算、
accessor/原型污染/循环/稀疏数组、timing 必填元数据、事件与标准错误码，以及原始异常在既有日志 sanitizer 中的字段和 stack。
按需路径另覆盖 533 个模块定义的目录启动、单模块缓存、跨层路径、转义命中、取消、忙态和错误日志隔离。
完整阶段仍按仓库规则运行单测、架构、文档及浏览器门禁。

## 7. 可选历史快照扩展

七个核心方法与 `ngb-provider/1.0` 保持独立。声明 `revisionSnapshots` / `cellMapping` 的来源可协商
[ngb-provider-snapshots/1.0](provider_snapshot_extension_v1.md) 的 `design.listRevisions` 与
`design.getRevisionMapping`；浏览器显式注入 codec，普通核心客户端不会自动接受额外方法。
历史目录提供各真实 revision 的完整 info，不以最新 metadata 改写 revision 伪造过去。
每侧创建独立不可变文档和源能力，canonical 模块名保持原值；取消使用精确 RPC ID。
映射/JSON 导入复用同一 [CellMapping v1](../../src/contracts/provider_snapshot.js) 契约。
失效对象、版本或 scope 为 `compare.mapping-partial` warning，回退结构匹配；损坏 JSON 原 cause
仅通过安全诊断快照记录一次。启动器代理继续透传有界字节，不解析扩展 DTO。
