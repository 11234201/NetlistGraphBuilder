# 10. 接入只读 Live Snapshot Adapter

本章用虚构的 `DemoHost` 说明如何把综合与 STA 宿主的内存设计接入 NGB。示例中的快照、锁和查询类均为 Adapter 自有接口，不对应任何商业工具或内部数据库。

实现时以 [Provider v1 契约](../design/live_data_provider_contract_v1.md)、[核心 Schema](../../src/contracts/data_provider.js)、[快照映射契约](../../src/contracts/provider_snapshot.js) 和 [历史扩展 Schema](../../src/contracts/provider_snapshot_extension.js) 为准。

源码提供两种可选的 Linux 示例。[Yosys Python Adapter](../../examples/yosys_adapter/README.md) 通过管道连接常驻 Yosys 进程，支持[第 11 章的选区回传练习](11-shell-bidirectional-workflow.md)。[C++17 进程内插件](../../examples/yosys_adapter/cpp_plugin/README.md) 在宿主主线程直接读取 RTLIL，执行 `ngb_provider_publish` 后才发布新快照，构建时需要匹配宿主的 Yosys SDK。两者都不随默认离线包分发，均不执行 STA。两者的锥体和路径查询限于模块内，遇到跨层或黑盒边界会报告限制，不支持有序 `through` 查询。

## 10.1 先接核心数据面，再协商快照扩展

浏览器通过 NGB 的同源代理访问 Adapter，数据直接进入 `Provider DTO → Netlist IR → analysis → layout → Scene → render → UI`，不需要生成临时 Verilog 或 Timing 文件。代理只转发 HTTP，不解释设计 DTO。

核心协议为 `ngb-provider/1.0`，包含七个查询入口：

| 方法 | Adapter 的责任 |
| --- | --- |
| `provider.getCapabilities` | 返回协议版本、只读声明、真实能力和更小的服务预算；有 STA 时提供可用的 `timingContexts` |
| `design.getInfo` | 返回稳定的 `designId`、当前 `sourceRevision`、顶层模块和模块数量 |
| `design.getHierarchy` | 根据显式 root、parent occurrence、depth、limit 和 cursor 返回层级页 |
| `design.getModuleGraph` | 读取指定版本、模块和 occurrence 的结构 DTO，包括已绑定参数与未连接 pin |
| `design.traceSubgraph` | 在全局节点与工作预算内计算 cone 或 path，返回真实 ROI 及截断边界 |
| `timing.getOverlay` | 返回绑定设计、版本、模块、occurrence、STA run、corner、mode 和 unit 的指标与路径 |
| `design.cancelRequest` | 取消指定查询；不能停止综合、修改设计或提交 ECO |

大设计可声明 `lazyModuleGraph` 按需加载模块。支持 `searchObjects` 时，用 `design.searchObjects` 分页返回规范对象引用，游标必须绑定当前版本、查询和作用域。支持 `revisionEvents` 或 `providerStateEvents` 时通过 `events.subscribe` 订阅 SSE。`provider.state` 仅通知忙闲状态，只有 `revision.changed` 提示新版本可用。

支持有序路径时声明 `traceOrderedPath`，并按顺序处理可选的 `through` 检查点，最多 32 个。不能把不同 bit 的同名 formal pin 合并成一个可任意穿越的节点，也不能忽略检查点后返回普通端点路径。

历史快照采用独立扩展协议 `ngb-provider-snapshots/1.0`：

| 能力 | 可选 RPC | 用途 |
| --- | --- | --- |
| `revisionSnapshots` | `design.listRevisions` | 列出仍可读取的历史版本及其元数据 |
| `cellMapping` | `design.getRevisionMapping` | 读取两份明确 source scope 之间的结构映射 |

按扩展 Schema 处理完整请求与结果，不自行添加字段或把扩展 RPC 冒充核心七方法。没有这些能力的 Provider 仍可使用核心 Live 功能；缺失历史版本和缺失映射分别处理，不能用当前版本或空映射伪造成功。

在工作台底部的 Live 状态行打开 **Snapshots**。选择 A（比较起点）和 B（比较终点），填写共用的模块与根模块。查看根模块时留空实例路径。进入子模块时点击 **Add instance**，按层级逐行输入规范实例名。实例名含有 `/` 时仍占一行。也可以在 **Advanced** 中直接编辑 JSON 数组。点击 **Compare snapshots** 提交。

**Reload revisions** 刷新目录，保留当前页面内同一设计上次选择的 A、B 版本和比较方向。若目录分页，点击 **Load more revisions** 查找较早的版本。取消翻页后可以从原页重试。若翻页期间目录更新或服务端反复返回同一页，比较按钮会暂时停用，请点击 **Reload revisions** 重新加载。撤销或重做时会自动翻页查找原版本对，最多查询 128 页。版本失效时需重新选择提示的一侧。双侧准备完成前取消或加载失败，仍可继续查看原有画布。

点比较配置栏的 **Mapping Compare** 打开底部抽屉。顶部显示版本和映射来源，也可用 **Import JSON mapping…** 导入映射。查看时序差值时请先核对比较条件。

1. 选 **All changes** 并排查看各类变化，也可单独选 **Added**、**Removed**、**Replaced**、**Rewired** 或 **Restructured**。
2. 每类可独立滚动。使用 **Group or cell** 按分组 ID、单元规范 ID 或显示名筛选。用 **Go to** 跳到该类中的指定组。来回切换类型时可继续查看原位置。
3. 核对一行里的两侧单元数，例如 `2 → 3 cells` 表示 A 侧两个单元对应 B 侧三个单元。点击该行定位这组单元。
4. 点 **×** 关闭抽屉，也可在列表行上按 `Esc` 返回 **Mapping Compare** 按钮。打开 Log 或 Diagnostics 也会收起映射详情。

发布 Adapter 前，应确认客户端与服务端采用同一份扩展契约。

## 10.2 版本号必须对应可保留的数据

`designId` 标识一个设计生命周期；`sourceRevision` 在成功提交设计变化后递增。以下内容一起构成快照身份：

```text
designId + sourceRevision + moduleName + rootModuleName + occurrencePath
```

保留 revision 数字、数据库地址或模块名称，不等于保留快照。历史读取必须持有不可变 DTO、持久化结构，或由宿主保证不会失效的只读版本句柄。可变数据库发生替换后，不能继续用旧地址回送新内容并标记为旧 revision。

历史目录中的元数据与实际保留的数据同时更新。保留策略应有版本数、对象数或字节预算；当前查询正在持有的快照不可被提前释放。版本已被清退时返回 `STALE_REVISION`，让客户端保留原画布并说明版本不可用。分页 cursor 绑定 revision、root、parent path 和查询形状，不能跨版本复用。

合成线程先完成数据库变更，再在一致的读取边界捕获新快照，最后发布 revision 事件。只改变 corner、mode 或 STA run，不应假装网表 revision 已变化；新的 overlay 仍须声明它实际分析的设计版本。

### C++ 宿主胶水示意

下面的 `Snapshot` 和 `ProviderFault` 是示意类型。导出模块与计算 ROI 的逻辑在 Adapter 中实现，NGB 无须包含宿主的头文件或链接其库。

```cpp
struct Snapshot {
  std::uint64_t m_sourceRevision;
  // 不可变的模块、连接与已绑定参数；不保存会失效的可变 DB 裸指针。
};

class SnapshotCatalog {
public:
  std::shared_ptr<const Snapshot> Acquire(std::uint64_t revision) const {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto found = snapshots_.find(revision);
    if (found == snapshots_.end()) {
      throw ProviderFault("STALE_REVISION");
    }
    return found->second;
  }

  void PublishReadSnapshot(std::shared_ptr<const Snapshot> snapshot) {
    const auto revision = snapshot->m_sourceRevision;
    std::lock_guard<std::mutex> lock(mutex_);
    if (snapshots_.count(revision)) {
      throw std::logic_error("A retained revision cannot be replaced");
    }
    snapshots_.emplace(revision, std::move(snapshot));
  }

private:
  mutable std::mutex mutex_;
  std::map<std::uint64_t, std::shared_ptr<const Snapshot>> snapshots_;
};

// HTTP worker：锁只用于取得受保留的句柄，遍历与序列化在锁外进行。
auto snapshot = catalog.Acquire(requestRevision);
auto result = ExportModule(*snapshot, query, cancellation, budgets);
cancellation.ThrowIfCancelled();
SendProviderResult(requestId, result);
```

`PublishReadSnapshot` 是宿主完成一次设计提交后的内部回调，不注册为 HTTP/RPC 写接口。捕获快照时若宿主不支持不可变版本，使用其受控读事务或短时读锁；无法获得一致读取权限时返回 `PROVIDER_BUSY`。已取得的历史不可变快照不必因当前设计正在写入而失效。

### Python 宿主胶水示意

```python
class SnapshotCatalog:
    def __init__(self):
        self._lock = threading.Lock()
        self._snapshots = {}

    def acquire(self, revision):
        with self._lock:
            snapshot = self._snapshots.get(revision)
        if snapshot is None:
            raise ProviderFault("STALE_REVISION")
        return snapshot

    def publish_read_snapshot(self, snapshot):
        # snapshot 在进入目录前已递归冻结，或拥有宿主的稳定版本句柄。
        with self._lock:
            if snapshot.source_revision in self._snapshots:
                raise ValueError("A retained revision cannot be replaced")
            self._snapshots[snapshot.source_revision] = snapshot


snapshot = catalog.acquire(params["revision"])
cancel.raise_if_cancelled()
result = export_module(snapshot, params, cancel, budgets)
cancel.raise_if_cancelled()
send_provider_result(request_id, result)
```

不能只用 `dict.copy()` 声称嵌套设计已经冻结。线程安全的目录也不能保护锁外仍在变动的底层对象。Python HTTP 层、宿主绑定和快照转换可以分模块实现；它们均属于 Adapter 进程，浏览器与 NGB 默认包不导入这些依赖。

## 10.3 Canonical 身份、ROI 与映射

canonicalId 与 displayName 分开保存。`occurrencePath` 是 canonical instance 分量数组，`["u_left", "nested/u[0]"]` 的第二项是一个实例名，不能再按 `/` 拆成两层。escaped scalar 的方括号也不能当作 bit selector；连接位序由 range、signalSpan、concat、repeat 等结构表达。

明确提供 `isHinst`、formal pin 方向、绑定参数和 null 连接。`unknown` 是合法的未知方向，不应为了通过显示或分析而改成 input/output。浏览器可以预加载有界模块定义，但层级实例列表应按 root/path 分页，不能把每次展开实现为无界全树展开。

跨层 ROI 的显示 ID 可以是派生的唯一 ID，但源身份必须来自实际源对象。qualified cell/net 使用完整 `sourceRef` 指明原 module、canonicalId、escaped 和真实 occurrence path；本版本的 ROI 源声明引用使用 `signalSpan:null`，原 DTO 声明仍保留自身 range/span。不要从显示 ID、显示标签或斜线重新推断源对象。未改变作用域的顶层 port/net 可省略 `sourceRef`，以保留原位选择语义。

例如 `buf0 @ ["u_left"]` 与 `buf0 @ ["u_right"]` 是两个不同源对象。两个派生 cell 不能声称来自同一个源 cell。查询侧的 pin/port bit 检查点仍使用显式 signalSpan，不能因源声明引用是 whole 而丢掉查询的 bit 范围。

`cellMapping` 的格式为：

```text
{ version: 1, from: SnapshotScope, to: SnapshotScope,
  groups: [{ id, from: CellRef[], to: CellRef[], change? }] }
```

| change | from / to 的含义 |
| --- | --- |
| `added` | 空集 → 新 cell |
| `removed` | 原 cell → 空集 |
| `replaced` | 对应对象的类型、层次或参数结构发生变化 |
| `rewired` | 对应对象的类型结构保持，连接结构发生变化 |
| `restructured` | 一对多、多对一或多对多的局部结构变化 |

映射引用必须同时匹配对应 scope、真实 canonical 对象及 escaped 标记。一个源 cell 只能被一个有效映射组认领。N:M 组保留成员集合，不能展开成 N×M 条一对一关系。映射只声明结构对应关系，UI 必须明确显示 **Provider Mapping／结构映射，非形式化等价证明**。

无法解析、引用失效、组重叠或版本不匹配时，拥有 Compare 操作的边界记录 `compare.mapping-partial` warning，保留可用组，并为未覆盖对象使用结构启发式；不能把整份比较清空或把启发式结果标记为 Provider 证明。用户也可以显式导入符合相同契约的 JSON 映射。

## 10.4 Timing 与历史对照

每份 overlay 包含 `designId/sourceRevision/moduleName/rootModuleName/occurrencePath` 和 `staRunId/corner/mode/unit`。历史 A/B 必须分别读取对应版本的 overlay，不能把 B 的 timing 附到 A 的旧 IR 上。只有相容的 corner、mode 和 unit 才显示 Slack 差值；缺失或不匹配时显示不可用原因，不补零、不冒充 fresh。

revision 事件只通知有新版本可用。客户端保留正在显示的版本、视图与 camera，并使旧 timing 指标立即失效；用户执行 **Refresh design** 后才安装新设计，再读取相应 overlay。Adapter 因此必须支持明确的旧版本读取，或诚实返回版本已不可用。

对于 STA path，保留全部有序检查点。支持 `traceOrderedPath` 的 Adapter 在同一次有界路径搜索中推进检查点状态；不支持该能力时报告不支持，不能悄悄把 STA 路径变成普通端点可达路径。

## 10.5 锁、取消、限额与错误

- 以公开预算和服务端更小预算的交集限制响应字节、对象数、位索引、层数、分页及搜索工作量。先核对尺寸再分配或展开，预算截断返回真实边界与 partial 信息。
- request id 在客户端生命周期内保持唯一，跨页/跨会话使用唯一前缀；trace 的 `requestId` 与请求关联遵循核心契约。取消只命中该请求，不能取消另一个同名模块或另一个 Compare side 的查询。
- 在受预算的遍历批次和序列化前检查取消。断线释放引用、锁、事件监听与定时器；重新连接按有界 `Last-Event-ID` 补发，不能无限保留事件或未完成查询。
- 使用公开 `PROVIDER_ERROR_CODES` 的数字码与符号码配对。写锁冲突返回 `PROVIDER_BUSY`，不存在对象返回 `OBJECT_NOT_FOUND`，不可读历史返回 `STALE_REVISION`；不能统一改成成功空图。
- RPC 仅允许读取、订阅与停止查询。综合、ECO、脚本执行和当前设计修改不注册到该只读服务。

日志由拥有操作的边界记录一次，包含 operation、code、requestId、设计/版本、root/path、side 和原异常 `details.error`，保留 stack/cause。取消与 superseded 不记 error；部分映射与预算截断使用 warning。诊断须有界且脱敏，不能输出 token、请求/响应正文、完整 IR 或设计文件；JSON 解析异常可能自带正文摘录，也须在保留原异常关联的同时省略该摘录。日志写入失败不能替换原失败。

## 10.6 启动、Tcl 与分发隔离

Adapter 只绑定 `127.0.0.1` 或 `::1`，自行验证 upstream Bearer；NGB 的本地 pair Bearer 与该 token 相互独立。启动器的 `--provider` 只接受显式回环 HTTP 地址与端口，不允许路径、userinfo、query、fragment、域名或重定向。上游 Provider token 通过 `NGB_PROVIDER_TOKEN` 或受控文件描述符提供，不写入 CLI 参数、ready JSON、状态文件或页面 URL。

Tcl 可以直接把 Provider 的监听地址传给启动器，无需解析设计 DTO。以下示例假定已启动 Adapter，端口请按实际输出替换，token 由受控启动环境提供。

```tcl
source /path/to/ngb/tools/eda/ngb.tcl
::ngb::ExportShellCommands
set state [file normalize ./demo_live.state]
set url [gui_start -binary /path/to/ngb -state $state -provider http://127.0.0.1:4174]
puts $url

proc HandleSelection {event} {
    set ref [dict get $event objectRef]
    if {[catch {dict get $ref localId} name]} {return}
    set revision [dict get $event documentRevision]
    set unit [dict get $ref unitId]
    set occurrencePath [dict get $ref occurrencePath]
    # 把 canonical name/path 作为数据传给宿主自己的定位接口；不要 eval。
    puts [list selection $revision $unit $name $occurrencePath]
}
::ngb::OnSelection $state HandleSelection
# 宿主继续执行事件循环；退出时释放订阅与托管服务。
# ::ngb::OffSelection $state
# gui_stop
```

只有托管 `StartGui/gui_start` 会话拥有事件鉴权材料；单独 Connect 不应猜测 token 或降级为匿名订阅。Tcl 8.5/8.6 均可使用公开辅助脚本，宿主仍负责运行自己的事件循环。更完整的快捷命令见 [远程工作台与 Tcl 集成](08-remote-workbench-and-eda.md)。

事件中的 `objectRef` 是工作台 UI ObjectRef，字段为 `localId/unitId`；Provider DTO 使用 `canonicalId/moduleName`。两者需要经过已有身份桥接。宿主定位时同时核对事件版本、托管会话的 root/snapshot 和 occurrence，不能仅按 localId 在当前可变数据库中搜索，或把旧版本选区应用到新设计。

Provider 事件的 `sourceScope` 保存同次选区提交的真实 `designId/documentId/sourceRevision/moduleName/rootModuleName/occurrencePath`。
其 `reference` 通过原 IR 与图的 signalIds/位区间事实映射为 Provider ObjectRef，不能靠去反斜杠猜测源名；原 UI ObjectRef 不变。
参考桥将显式源引用传入 owner；缺来源、版本不等于 live DB 或 occurrence 不匹配都拒绝。明确没有宿主对象的展示接点使用 `reference=null` 并正常跳过。
版本/作用域校验与实际 `select/stat` 共用写锁，选择或统计失败恢复旧选区。手工 owner 的无版本选择接口不作为 GUI 事件的兼容入口。

Adapter 的宿主绑定、第三方库、构建依赖和示例设计放在独立、显式选择的包或私有仓库。默认 Windows 离线包与浏览器运行时继续不依赖它们；Linux 单文件启动器的 glibc/Tcl 验证也不能替代宿主 SDK 自身的 ABI 验证。

交付时保留同一快照下的核心 Schema、可选扩展、取消/忙状态、历史保留、映射降级、日志详情与 JSONL、真实 SVG/Canvas 和独立 SVG 导出证据。可复用 [Mock 聚焦测试](../../tests/unit/mock_eda_provider.test.js) 与 [真实 Live Provider 浏览器验收](../../tests/e2e/live_provider_e2e.mjs)，再补宿主专有转换的测试；本仓库的合成用例不能替代外部 Adapter 的独立签收。

---

> 下一章：[11. Tcl / Python Shell ↔ NGB 双向联动完整指南](11-shell-bidirectional-workflow.md)
