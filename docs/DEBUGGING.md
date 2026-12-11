# 排障与阅读路由

用于从症状定位责任边界、契约和测试。本文是导航，不替代源码、架构或现行验收规则；修复后同步更新受影响的映射，不在这里追加修复流水账。

## 共同入口

1. 先读 [AGENTS.md](../AGENTS.md) 全文。网表、布局、渲染和画布任务另读 [原理图 Skill](skills/netlist-schematic/SKILL.md) 的公共规则（含输入输出、自检与验证矩阵）及适用分层约束。
2. 根据下表阅读拥有行为的架构章节和必要上下游契约；跨层任务合并路由。责任不明先读 [分层原则](ARCHITECTURE.md#分层原则) 与 [静态依赖门禁](ARCHITECTURE.md#模块边界与静态依赖门禁)，再缩小范围。
3. 新功能、缺陷修复、异步用例变更必读 [日志开发与验收](SKILLS_AND_RULES.md#7-错误日志开发与验收要求)。静态依赖不等于完整调用图；动态 actions 还需核对声明和装配。
4. 范围变更、计划实施、历史决策追溯再读 [总计划](PLAN.md) 与对应专题/阶段计划；局部修复不默认通读阶段执行历史。不得以阅读路由省略验收。

## 按责任边界阅读

| 涉及范围 | 架构/设计中必须阅读的相关章节 | 按需扩展 |
| --- | --- | --- |
| Parser、IR、推断、图提取 | [架构](ARCHITECTURE.md) 的 `src/parser/`、`src/netlist/`、`src/infer/` 中受影响部分及 [数据模型核心不变量](ARCHITECTURE.md#数据模型核心不变量) | Skill 的 Parser 与图模型；层次、别名和 Focused 变化同时读对应展示契约 |
| 总线、表达式与算子 | [多比特设计](design/multibit_netlist_design.md) 的连接区间、表达式宽度与工作区契约 | 先对照 `tests/fixtures/multibit/` 的原始输入。导线缺失检查连接区间和显示投影；Bits 细节预算耗尽后的拼接/复制检查 `connection_resolver.js` 的有界紧凑片段及 `multibit_compound_budget.test.js`。嵌套复制负载检查 `graph_signal_connections.js` 的重复来源记录。三阶段工作区漏边/位宽回归检查 `netlist_stage_semantics.test.js`。算子降级检查语法或接口证据，跨模式选区检查 ObjectRef 映射 |
| Timing | [架构](ARCHITECTURE.md) 的 `src/timing/`；[时序格式规范](design/timing_format_spec.md) 的涉及格式 | Skill 的 Timing；显示变化另读 [设计规范](DESIGN_SPEC.md) 的相关交互 |
| Layout、routing、测量 | [架构](ARCHITECTURE.md) 的 `src/layout/`、策略与子模块职责；[AnchorLayered 入口](../src/layout/anchor_layered/README.md) | Skill 的 Layout；[设计规范](DESIGN_SPEC.md) 的画布操作与原理图绘制；[Simple 移除验收](plans/multibit_netlist_implementation.md#p1d1-移除-simple) |
| Render、canvas、UI | [架构](ARCHITECTURE.md) 的 `src/render/`、`src/ui/`；[设计规范](DESIGN_SPEC.md) 的对应交互及可访问性要求 | Skill 的 Render；若改变提交/取消，还读下面工作区边界 |
| 工作区、导航、导入、历史 | [架构](ARCHITECTURE.md) 的 `src/application/` 与 `src/app/`；Skill 的状态/产物隔离 | [设计规范](DESIGN_SPEC.md) 的搜索定位、Compare 或导入相关章节；领域输入/输出契约 |
| AIG | [架构](ARCHITECTURE.md) 的 AIG Single、Show Path 或结构分析相关章节；[设计规范](DESIGN_SPEC.md) 的 AIG 图形与工作台 | 研究内容先读 [AIG 冻结](plans/aig_fast_layout_freeze.md)；读取研究不授权恢复研究 |
| 日志、诊断、存储 | [过程日志架构](ARCHITECTURE.md#过程日志与错误诊断)、[日志开发与验收](SKILLS_AND_RULES.md#7-错误日志开发与验收要求) | [日志使用/导出](guide/09-logging-workflows-and-faq.md)；若改恢复时序，还读工作区边界 |
| 开发工具、Agent 规则 | [静态依赖门禁](ARCHITECTURE.md#模块边界与静态依赖门禁)、[文档和技能维护](SKILLS_AND_RULES.md) 第 1–4、6 节 | 修改工具的失败边界仍适用日志要求；修改技能按 `skill-creator`；不扩展运行时依赖 |

## 常见问题

以下是已经核对的定位起点，不表示当前存在这些缺陷，也不保证枚举了全部影响面。表中的源码与测试路径相对仓库根；聚焦命令在仓库根执行。

### debug-editing

普通页面不显示 Adjust 或远程返回 `DEBUG_REQUIRED` 是预期行为。`app/debug_editing.js` 从页面 URL 的显式 `debug=1` 读取能力，`workbench_controllers.js` 为 UI、Single/Compare 控制器与远程命令注入同一对象；Session/Golden 不能授予编辑能力。恢复旧覆盖、自动 bus Join 放置与共享局部路由不受此门禁影响。拒绝命令的原始异常由 `remote_workbench.js` 按原命令 operation、requestId 和文档/side 记录一次；真实浏览器验收为 `npm run test:debug-editing-browser`，包含 Log 详情和 JSONL 导出。

### layout-policy

signed bounds 的基础契约由 `foundation/world_bounds.js` 拥有，显式矩形优先、旧 extent 仍按零原点解释。`layoutValidator.js` 继续检查逻辑与物理路由，不能以负坐标为由关闭 bounds 校验。`getReframedViewportTransform` 经 `workspace_viewport.js` 接入共享挂载边界，非法 frame 抛出有界诊断，由拥有挂载/恢复生命周期的边界记录原异常；零尺寸容器延迟转换。阶段状态及正式启用条件见[自由画布计划](plans/signed_world_coordinates_and_canvas_plan.md)。

Debug 拖动或远程 `adjust move` 跨原点后其它组件变化，先检查 `nodeOverrides.js` 的共享有限位置入口与 `positionedRouting.js` 的局部失效集合：位置允许四象限及 0/-0，不能恢复 UI clamp 或全图 rebase。紧 `graph.bounds` 来自一次实际几何收集，`width/height` 是跨度；旧 camera 的 `legacyViewportBounds/Translation` 不能作为实际节点平移或路由评分输入。新工作区 `topPadding` 默认为 0，旧档的实际 p 仍平移自动基底；已保存的绝对覆盖不能再加一次 p。

极远位置导致异常或卡住时检查 `layout/spatialIndex.js` 的数字几何和 safe bucket key。±1e6 属于有效回归范围；如 ±1e20 已不能安全递增派生 key，应立即抛 `geometry.spatial-index-invalid`，由原 UI/远程拥有边界保留 `details.error`、stack/cause 和工作区上下文并记录一次。不能只捕获错误消息、静默忽略或新增任意坐标 cap；宽范围查询必须保留 occupied-bucket fallback。自动 Join 仍使用碰撞/权威路由校验与 64-edge 预算，候选被正常拒绝不记 error。

内容 bounds 或后端改变时跳动先核对 canonical transform 与 viewportFrame 是否同次读取/提交，不能复制 Compare raw transform。两侧联动使用相同 CSS 平移量、相同倍率比例和归一化指针锚点；到缩放边界时取两侧共同 factor。`viewport_zoom.js` 允许超出手动范围的有效 camera 连续向范围内缩放，不能把 reframe 后的小 raw scale 强行拉回 0.25。LOD 使用实际 CSS 倍率。

旧档挂载后拖动独立组件却改变另一组件的 Join，检查保留自动图的 `legacyJoinPlacement` 标记是否随 Artifact snapshot 复制，以及 `applyWorkspaceOverrides` 在未显式给 flag 时是否继承它。只按挂载后已变有效的 frame 重新判断，或仅用 WeakSet 记原对象 identity，都会丢失同一自动基底的兼容策略。fresh 自动图必须按本次 false 请求清掉 provider 夹带标记；不能添加 Session 字段或钳制用户负覆盖。回归见 `tests/unit/legacy_join_lifetime.test.js`。

旧档有 camera、缺 frame 与坏 frame 必须区分：前者重建旧参考，后者记录 `viewport.frame-invalid` warning 并只 Fit camera。挂载前 pending Fit 的新档同时省略 camera/frame，恢复时直接 Fit；内存历史保留 null 意图，不能误走 legacy。普通手势回到 identity 不等于显式 Fit。Session operation 为 `session.restore`，历史为 `history.restore`，细节保留原始 `details.error`。浏览器稳定入口为 `npm run test:signed-coordinates-browser`；可用 `NGB_SIGNED_SECTIONS=gate,session npm run test:signed-coordinates-browser` 选择同尺寸/异尺寸恢复、坏档、Log 详情及下载 JSONL 场景，完整阶段矩阵见上述计划。

```sh
node --test tests/unit/signed_world_bounds.test.js tests/unit/viewport_reframe.test.js tests/unit/layout-workspace.test.js
node --test tests/unit/signed_position_overrides.test.js tests/unit/spatial_index_precision.test.js tests/unit/positioned-routing.test.js tests/unit/multibit_bus_adapter_workspace.test.js
```

Netlist 现行策略只保留 `spacing.cellSpacing`、`cellPinPitch`、`margin` 与 `topPadding`。旧 Session/Golden 可以继续读取；`layoutPolicy.js` 和 Netlist 会话导入桥忽略退役的 14 项 spacing、11 项 features、8 项 layering 及 `wireLanePitch`，新 Session 不再写出这些无效配置。不要把此白名单或旧 padding 迁移施加到公共 ViewSession、通用 codec 或 AIG，也不要据此删除共享测量、Focused 顺序组、自动 Join 放置或局部路由。

旧档顶部偏移恢复错误先查 `normalizeLegacyNetlistLayoutPolicy`：Session v1/v2、Golden v1～v5 缺 policy/缺 padding 或非法非有限值必须补旧 160，显式 0/160/800 依旧 Number 及范围规则处理，不能继承上一个文档的 p。新文件明确写实际 p，普通/诊断 Golden 都不增加 camera。旧档后新网表仍带留白时，查 `netlist_workspace_policy.js` 与 `loadDesign` 的显式 archiveRestore/实际 canAppend：普通替换仅 reset p0，moduleName-only 启动提示仍是普通替换，实际追加/Compare merge、模块/Focused/Compare/Reset 保 p。提交前取消或解析/模块校验失败保留旧策略；取消不记 error，失败沿导入拥有边界保留原异常。

开发比较工具 `tools/compare_eq012_layouts.mjs` 保留有效的 `--cell-spacing`；`--fanout-x`、`--recursive-tree-max-shift`、`--carrier-min-fanout`、`--balanced-placement`、`--minimal-span`、`--long-edge-dummies`、`--physical-carriers`、`--routing-driven-spacing`、`--recursive-tree` 已退役，调用应明确失败，避免生成看似使用了这些参数的实验报告。远程 spacing 仅接受 `--cell`；`workbench_commands.json` 的命令选项与全局 arity 均不再声明 `wire`。历史计划和冻结报告中的旧参数只用于追溯。

比较工具失败以非零退出码和有界 JSON 诊断返回，保留原始异常及 cause；`operation=layout.compare-eq012`，退役参数为 `code=layout.retired-policy-option`，参数校验先于 fixture 读取和布局。显式 Netlist 策略命令仍拒绝非法对象；旧档中已退役字段的忽略属于正常兼容，不记错误。

```sh
node --test tests/unit/layout-policy.test.js tests/unit/layout-golden-import.test.js tests/unit/view_state_migration.test.js tests/unit/session-codec.test.js tests/unit/compare_layout_options.test.js tests/unit/remote_workbench.test.js
node --test tests/unit/signed_coordinates_compat.test.js tests/unit/multi-source-import.test.js tests/unit/startup-input-lifecycle.test.js tests/unit/workspace-cache-dependencies.test.js
```

### golden-export

普通 `Save Golden` 不包含 `edges`、`diff`、`quality` 或 `svgSnapshot` 是预期行为；恢复依靠身份、节点几何、覆盖、布局策略与视图设置，连线按当前源图重新计算。`domains/netlist/layout_golden.js` 保持 v1～v5 加载兼容，旧诊断字段不参与恢复。旧投影几何迁移和 `golden_geometry.js` 的合法自动布局回退仍属于正式恢复路径；旧档 padding 缺省补 160，显式 p 与绝对坐标继续有效，普通/诊断新档写出实际 p，包括 0。

在显式 `?debug=1` 页面通过 `File → Save Golden diagnostics` 或远程 `golden save <输出> --diagnostics` 才导出完整证据，无需开启 Adjust。质量只计算基底和当前图各一次并保存在 `diff.quality`，不再重复顶层 `quality`，也不再生成依赖旧 `node.level` 的 `sameLevelOrderChanges`。普通保存不为状态提示执行完整比较或生成 SVG；独立 `Export SVG` 继续可用。

导出入口由 `app/golden_controller.js` 拥有，UI 失败以 `operation=export-golden`、`code=golden.export-failed` 记录原始异常；未授权的诊断请求保留 `DEBUG_REQUIRED`。远程拒绝或导出失败由 `remote_workbench.js` 按原命令 operation、requestId 和工作区上下文记录一次，不由 capture 路径重复记录。验收核对普通与诊断文件恢复一致、旧完整存档、默认页面拒绝，以及 Log 详情和 JSONL 中的异常上下文。

```sh
node --test tests/unit/golden_diagnostics.test.js tests/unit/golden_export_controller.test.js tests/unit/remote_golden_commands.test.js tests/unit/layout-golden-import.test.js tests/unit/config_export_logging.test.js tests/unit/remote_navigation_commands.test.js
```

### focused-order-groups

Focused fanin 分支顺序异常先检查 `legacy_measurement.js` 生成的 `orderGroups` 和 `layout/layered/focusedTreeBlocks.js` 的成员归属；共享节点应同时记录所有分支 owner，不复制节点或改写坐标。当前坐标由 AnchorLayered/ELK 分配，旧 balanced、membership-block 和 recursive tree placement 已删除。共享几何、局部路由、旧存档覆盖恢复及 `topPadding` 不属于这次删除范围。

分支碎片、父子中心误差、层次与受控 sink 间距统计已迁至 `tools/layout_diagnostics/`，从开发比较工具 `compare_eq012_layouts.mjs` 查看。统计只读取完成的布局，不参与排序或几何修复；无 Focused cell 或空图返回正常空统计。工具异常继续由 `layout.compare-eq012` 边界记录原始异常并返回非零退出码。

```sh
node --test tests/unit/focused-tree-blocks.test.js tests/unit/anchor_layered_focused.test.js tests/unit/branch-placement-metrics.test.js tests/unit/focused_tree_metrics.test.js
```

### compare-search

症状：Compare 搜索命中错误侧、改变配对后仍激活旧结果。`createWorkbenchSearchScope` 拥有已 Apply 的配对作用域/版本；`createCompareSearchNavigation.handle` 核对对象身份和请求，新候选成功后经 `createCompareSearchCandidate.commit` 与 Compare session bridge 提交 roots。选区/视口最终走注入的 `select`，不要改隐藏的 Single 状态。

契约：工作区边界，以及 [设计规范](DESIGN_SPEC.md) 的“搜索定位”“Compare 作用域”。失败由导航边界记录 `operation=search.compare.navigate`、`code=search.compare.failed`，带 side/request/document；已挂载后的展示异常归渲染边界。正常无匹配、取消和过期结果不记 error。

Focused 搜索的新图已显示但 Back 无法移除新 root，先核对 canonical roots、history entry 与已挂载 graph 是否一致。候选安装会先提交新的 camera/frame；纯相机或 ResizeObserver 重投影不应使导航过期。导航有效性比较实质 query、depth、focus、path、selection 与不可变 overrides/policy 身份，不能用 raw viewport/revision，也不能把 Map 当普通 JSON 签名。`prepareWorkspaceCandidate.install` 在改动 DOM/camera 前检查 `pathCurrent`，接受后在同一同步提交中发布对应 query；`commitPath` 不能再次静默跳过。门前真正过期正常取消且保留旧图，不记 error。

```sh
node --test tests/unit/compare_search_boundaries.test.js tests/unit/compare_search_navigation.test.js tests/unit/compare_search_viewport_commit.test.js
```

### import-lifecycle

症状：快速导入时旧文件覆盖新工作区、取消后迟到提交。`createImportRequests.begin` 拥有当前请求并中止旧 signal；`createQuickInputController` 在读取/分类/加载后检查当前性，`bindWorkbenchInput` 把同一请求交给领域导入。解析后的 Netlist 数据由 `createInputController.loadDesign` 与既有 session/import 边界应用；不能把“保留已解析数据”和“保留旧画布”混为一项策略。

AIG 切换到 Netlist 时，`domain_view_commands.js` 在原 `onDesignParsed` 回调之后再次检查同一 signal（含 quick-input 的 request.signal），再离开当前领域。回调中取消保留原 AIG 与后台 Netlist 文档/策略，不记 error；回调抛错沿原导入边界记录一次原异常，正常导入才继续切域。`signed_coordinates_compat.test.js` 覆盖直接导入、文本导入与 Log/JSONL。

`initializeApplication` 的常规启动、manifest loader 与失败后的内置示例回退共享同一 request.signal。回退进行中的取消或过期在启动拥有边界正常结束，不把 AbortError 变成额外 startup error 或未处理的拒绝；非取消回退失败仍保留原异常传播。`startup-input-lifecycle.test.js` 通过真实渲染控制器验证信号传递、取消后迟到结果不提交，以及各失败拥有边界的日志。

契约：工作区边界、[架构 AIG 接入](ARCHITECTURE.md) 的导入请求说明，以及 [设计规范](DESIGN_SPEC.md) 的导入/取消约定。请求管理器自身不记日志；quick-input 边界用 `import-file`/`import-batch` 等 operation，code 优先保留异常 code，否则为 `operation + ".failed"`；Netlist 加载可见 `import.netlist`/`netlist.load-failed`。失败和取消行为按所属领域核对。

```sh
node --test tests/unit/import-requests.test.js tests/unit/quick-input-controller.test.js
```

### render-generation

症状：切换模块后旧计算或 DOM 批次仍提交。`createJobCoordinator` 负责 document/session revision，`createWorkspaceExecution` 协调任务和提交；`createRenderGeneration` 仅守卫 DOM 代际。`createWorkspaceRenderController` 在当前请求下更新 graph/scene 和挂载；Compare 还需检查对应侧的工作区控制器。不能用 DOM token 代替计算身份校验。

契约：工作区与 Render 边界、Skill 的状态/产物隔离及渐进渲染。挂载失败由 `reportWorkspaceRenderFailure` 记录 `render.mount`/`render.mount-failed`；provider 失败为 `layout.provider`/`layout.provider-failed`。取消和旧任务回调不挂到新画布，不能为诊断改变降级策略。

冷 Scene 性能检查须分别统计完整 paint bounds、Display、索引与实际 SVG，使用全新 Scene，不能以缓存产物代替首次构建。物理导线编译保持原生 flatMap/map 的稀疏数组、回调顺序和异常传播语义，公开 SVG/Display/snapshot 仍为普通数据记录。相关回归包含 signed 几何、标签/junction、文字度量和回调异常，不能为减少分配跳过完整呈现度量或把坏 segments 变成成功空图；本轮收尾不引入记录类或索引算法优化。

挂载后 `MutationObserver → capture → snapshot` 重复读取容器矩形时，检查 `workspace_presentation.js` 的已提交参考与 `canvas_resize_controller.js` 的 childList 捕获。只有 DOM、Host identity 与 canonical frame 值均匹配才复用尺寸；不要比较 SVG Float32 viewBox 来判断参考有效。首次、legacy/pending Fit、零尺寸或不匹配挂载保留测量，真实 ResizeObserver 与显式 refresh 继续测量。该元数据仅随挂载存活并参与事务回滚，不新增存档字段。读取失败由 `workbench_viewport_bridge.js` 以 `viewport.resize.capture` / `viewport.capture-failed` 保留原异常；去重限于同一 mount、文档版本、view/side/session 的连续失败，成功读取后重新开始，不能吞掉其它文档或侧的诊断。

退出 Compare 后替换设计出现 `View unitId is required`，检查 `workbench_view_context.js` 的 `readWorkbenchViewportData`：隐藏旧挂载仍有观察器与 DOM，必须先判断活动视图，再延迟读取 canonical Session。非活动挂载不创建或替换会话，也不记 capture error；保留三挂载观察及 AIG 自有投影优先级，不能放宽 unitId 校验或吞掉真实活动视图异常。回归见 `workspace_mount_capture.test.js` 与完整跨层路径浏览器用例。

```sh
node --test tests/unit/render-generation.test.js tests/unit/workbench-lifecycle.test.js
node --test tests/unit/wire_scene_compilation.test.js tests/unit/netlist_caption_metrics.test.js
node --test tests/unit/workspace_mount_capture.test.js tests/unit/canvas-resize-controller.test.js tests/unit/workbench-viewport-bridge.test.js tests/unit/workspace_viewport_commit.test.js tests/unit/workspace_svg_transaction.test.js
```

### history-restore

症状：恢复触发重复历史、重复保存或使用旧产物。`createHistoryController` 拥有恢复代际、事务和 `viewHistory`；`createStateCommandsController` 经 Single/Compare session bridge 写 canonical 状态。`bindViewHistoryCallbacks` 将异步成功绑定到原事务；`createSessionPersistenceController.persistSession` 只保存，不能隐式记录历史。

契约：工作区边界的命令 effects、兼容入口、不可变快照和事务化历史。恢复失败为 `history.restore`，code 有 `history.module-unavailable`、`history.restore-failed`、`history.render-failed`；保存失败由持久化边界记录 `save-session`/`session.save-failed`。恢复中的状态写入与普通命令路径分别核对。

```sh
node --test tests/unit/history_commit_migration.test.js
```

### fanout-inspection

点击连接多个 Join 的 FANOUT 节点后 Connections 为空，检查 `graphInspector.js` 的 hub 邻接查询与 `netlist_object_inspection.js` 的 `createNetlistFanoutInspection`：hub 只存在于派生显示图，应从当前侧显示图读取上游驱动和下游 Join，不能在源图中查询 hub ID。连接按方向、引脚与线网分组，复用关联目标分页。

同网多个驱动的 hub 误选、Cell spacing 调整后详情清空或历史恢复丢失选区，检查 `fanoutHub.js` 派生的稳定 `ref.localId` 与 occurrence、`graph_object_refs.js` / `compare_objects.js` 的身份查询和 Single bridge 的显示图选区投影。稳定身份按驱动节点及布线组区分，不能用 net 名或会随全图分组顺序变化的布局 ID 代替；旧布局 ID 保持兼容。`lostProjectedSelection` 由 Single/Compare 共用，在 hub 不再存在或 occurrence 改变后清除选区，不能误选复用旧布局 ID 的另一个 hub。

显示查询异常由上述检查边界以 `netlist.inspector.fanout-hub` / `netlist.fanout-hub-connections-unavailable` 记录原异常并回退至源图逻辑端点；同一侧、显示图、hub 的连续失败去重，成功查询后解除去重。浏览器回归验证 Single/Compare 的 SVG/Canvas 点击、翻页、Join 定位，以及 Log 详情和 JSONL 导出。

```sh
node --test tests/unit/fanout_hub_inspection.test.js tests/unit/graph-inspector.test.js tests/unit/inspector-panel.test.js
node tests/e2e/fanout_hub_inspection_e2e.mjs
```

### process-log

症状：详情/JSONL 丢异常上下文、重复记录或日志故障遮蔽原异常。拥有操作的边界传 `details.error`；`createProcessLog` 与 `sanitizeLogDetails` 拥有有界快照，`createProcessLogController` 拥有过滤、复制、导出和同一异常对象去重。`toJsonLines` 导出模型的同一脱敏内容；日志控制器不拥有业务状态。

契约：[过程日志架构](ARCHITECTURE.md#过程日志与错误诊断)、日志开发与验收及 [导出说明](guide/09-logging-workflows-and-faq.md)。复制/导出失败分别为 `copy-log`/`export-log`，这两个入口当前没有固定 code；业务异常的 operation/code 必须回查原拥有者，不能在地图中虚构。

```sh
node --test tests/unit/process-log.test.js tests/unit/process-log-controller.test.js
```

## 人工核对的源码与测试映射

本表是 CLI 消费的唯一人工映射。证据为人工核对，非完整调用关系；修改路径/符号时同步维护。每条 tests 是起始验证集合，不替代条件门禁。

<!-- context-routes:start -->
| route | file | symbol | tests |
| --- | --- | --- | --- |
| debug-editing | `src/app/debug_editing.js` | `createDebugEditing` | `tests/unit/debug_editing.test.js`, `tests/unit/debug_editing_cancellation.test.js`, `tests/unit/remote_navigation_commands.test.js` |
| golden-export | `src/domains/netlist/layout_golden.js` | `createLayoutGolden` | `tests/unit/golden_diagnostics.test.js`, `tests/unit/layout-golden-import.test.js` |
| golden-export | `src/app/golden_controller.js` | `createGoldenController` | `tests/unit/golden_export_controller.test.js`, `tests/unit/config_export_logging.test.js`, `tests/unit/workbench-lifecycle.test.js` |
| golden-export | `src/app/remote_layout_commands.js` | `createLayoutCommands` | `tests/unit/remote_golden_commands.test.js`, `tests/unit/remote_workbench.test.js` |
| compare-search | `src/app/workbench_search_scope.js` | `createWorkbenchSearchScope` | `tests/unit/compare_search_boundaries.test.js`, `tests/unit/compare_search_navigation.test.js` |
| compare-search | `src/app/compare_search_navigation.js` | `createCompareSearchNavigation` | `tests/unit/compare_search_boundaries.test.js`, `tests/unit/compare_search_navigation.test.js`, `tests/unit/compare_search_viewport_commit.test.js` |
| import-lifecycle | `src/application/import_requests.js` | `createImportRequests` | `tests/unit/import-requests.test.js`, `tests/unit/quick-input-controller.test.js` |
| import-lifecycle | `src/app/workbench_input_bindings.js` | `bindWorkbenchInput` | `tests/unit/import-requests.test.js`, `tests/unit/quick-input-controller.test.js` |
| liberty-stream | `src/domains/netlist/liberty_source.js` | `readLibertySource` | `tests/unit/liberty_stream_import.test.js`, `tests/unit/liberty_input_lifecycle.test.js` |
| liberty-stream | `src/app/remote_input_source.js` | `createRemoteInputSource` | `tests/unit/liberty_stream_import.test.js`, `tests/unit/remote_workbench_browser.test.js` |
| import-lifecycle | `src/ui/quick_input_controller.js` | `createQuickInputController` | `tests/unit/import-requests.test.js`, `tests/unit/quick-input-controller.test.js` |
| render-generation | `src/render/renderGeneration.js` | `createRenderGeneration` | `tests/unit/render-generation.test.js`, `tests/unit/workbench-lifecycle.test.js` |
| render-generation | `src/app/workspace_render_controller.js` | `createWorkspaceRenderController` | `tests/unit/render-generation.test.js`, `tests/unit/workbench-lifecycle.test.js` |
| fanout-inspection | `src/app/netlist_object_inspection.js` | `createNetlistFanoutInspection` | `tests/unit/fanout_hub_inspection.test.js` |
| history-restore | `src/app/history_controller.js` | `createHistoryController` | `tests/unit/history_commit_migration.test.js` |
| history-restore | `src/app/state_commands_controller.js` | `createStateCommandsController` | `tests/unit/history_commit_migration.test.js` |
| process-log | `src/app/processLog.js` | `createProcessLog` | `tests/unit/process-log.test.js`, `tests/unit/process-log-controller.test.js` |
| process-log | `src/ui/process_log_controller.js` | `createProcessLogController` | `tests/unit/process-log.test.js`, `tests/unit/process-log-controller.test.js` |
| rtl-always | `src/parser/always_parser.js` | `parseAlwaysBlock` | `tests/unit/always_parser.test.js` |
| rtl-always | `src/netlist/always_graph.js` | `lowerAlwaysBlocks` | `tests/unit/always_graph.test.js`, `tests/unit/always_workspace.test.js` |
| rtl-always | `src/app/cell_recognition_log.js` | `createCellRecognitionReporter` | `tests/unit/cell_recognition_log.test.js` |
<!-- context-routes:end -->

## 查询与验证

开发期只读查询（离线、无需安装；不会按查询路径加载或执行目标模块，仅静态复用既有日志基础设施）：

```sh
node tools/context_query.mjs --file src/app/compare_search_navigation.js
node tools/context_query.mjs --symbol createCompareSearchNavigation --limit 20
```

输出区分 AST 模块依赖、端口声明、人工映射和候选/未知关系；截断与歧义需继续核对，不能解释为“没有其它依赖”。动态 actions 在 `src/app/workbench_controllers.js` 装配，沿对应 controller 的 `ports.services` 追踪；静态 import 无环不证明用例调用无环。

CLI 返回 JSON，默认每组最多 20 条（`--limit` 为 1–100），长字段明确截断。`partial` 表示歧义、截断或未知端口；失败返回非零退出码及结构化诊断，正常无引用方保持成功。符号查询仅覆盖模块级命名声明，测试候选仅覆盖顶层单测的直接 AST 引用及上表人工映射。

调试先跑上述聚焦测试，完成仍遵守 [AGENTS.md 验证要求](../AGENTS.md#verification-and-fixture-policy)：普通代码改动跑 `npm test`，条件触发时跑 determinism/fixtures、full-node mapped、benchmark 或 Windows release。查询结果不自动决定可省略哪些测试。现有 runner 只发现顶层 `.test.js`，不要直接把测试搬入子目录。

新增文档/规则跑 `npm run test:docs`；开发工具改动跑聚焦测试、`npm test`、架构与文档检查。大规模构建、测试和日志留在 `mfs-remote`，失败摘要、命令、退出码和完整日志路径带回即可；涉及用户工作流的错误验证还需实际检查 Log 详情与 JSONL。
