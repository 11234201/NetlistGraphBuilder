# Netlist Renderer Auto 视图范围与阈值评估计划

2026-12-12 · 已实施，代码基线 `5c0f0a77`。采用 **C 组**，Whole、Focused、Show Path 按最终显示图选择后端。使用方式见[指南](../guide/04-layout-routing-and-adjust.md)，测试数据和复测命令见第 6 节。

**目标**　在 Whole、Focused 和 Show Path 中，用每侧最终要绘制的图选择 SVG 或 Canvas 2D。让大型路径图在 Auto 下平滑缩放、平移，同时保留小图的 SVG 悬停提示和文字点击能力。

**决策顺序**　先复现并修复 Canvas 回退，再分别验证视图范围和阈值。经真实 Auto 挂载、功能、性能和回归验证，默认值为 **节点数 > 1,000 或物理线段数 > 8,000**。两项均压线时仍选 SVG。

## 1. 为什么需要重新测量

[原双后端规划](eda_platform_hierarchy_and_canvas_plan_2026_12.md)提过超大局部图可以用 Canvas。[原实施方案](eda_platform_development_roadmap_and_methods_2026_12.md)和 [AC-09](eda_platform_acceptance_criteria_2026_12.md)主要验证 Whole。基线版本的[后端选择函数](../../src/render/render_backend_policy.js)在遇到非 Whole 模式或 `graph.path` 时直接选 SVG，只有普通 Whole 才比较 2,000 个节点和 15,000 个物理线段。

### 固定复现用例

1. 在新页面保留 Auto、Buses 和默认布局引擎，加载 [dp_020_mapped.v](../../tests/fixtures/mapped/datapath/dp_020_mapped.v) 的 `tc` 模块。
2. 在 Search-first 搜索输出端口 `y_out`，用 **Add as end** 直接加入查询，保留空 Starts，关闭 Across hierarchy。不要先打开 Whole 或把端口加成 Focused root。
3. 点击 Apply，确认提交的查询与下方一致。记录报告，关闭弹窗后执行 Fit、滚轮缩放、空白拖动、节点和多段线网点选。

```json
{"enabled":true,"starts":[],"ends":["[\"port\",\"output\",\"y_out\",null]"]}
```

| 2026-12-12 单次诊断 | 观测结果 | 用途 |
| --- | --- | --- |
| 路径报告 | Complete，325 个自动起点，64 个终点，1,730 个节点，4,741 条逻辑连线 | 确认选择了整条 64 位输出总线 |
| AnchorLayered 最终显示图 | 1,738 个节点，4,749 条边，12,627 个物理线段 | Auto 的判定依据为节点数和物理线段数 |
| 原 Auto → 手动 Canvas | SVG 挂载 70,083 个 DOM 元素，Canvas 挂载 5 个 | 对比同一个挂载容器的后代元素数量 |
| 缩放 / 平移帧间隔中位数 | SVG 约 500 / 267 ms，Canvas 均约 16.7 ms | 复现卡顿，不能据此确定全局阈值 |

该次在高负载 Linux 服务器、无头 Chrome 146、1440 × 900、DPR 1 下测得。诊断时的 `4febe535` 与本计划基线的运行时代码相同。SVG 仅收到 3 次滚轮和 5 次平移输入，切换 Canvas 时已有布局。数字仅供复现，不能当作冷启动比较或 Windows 验收。历史 Windows 四例记录中，1K 和 `dp_020` 的 Canvas 对照缺失，且 Whole 的数据不能替代这条路径。

仅扩大适用范围会让此图继续走 SVG，仅降低阈值也会被路径判断拦截。需要同时验证两项变化。路径查询、布局、路由和 Scene 编译仍然耗时，单独记录 Apply 等待与图出来后的交互。

## 2. 后端选择规则

在 [工作区展示层](../../src/app/workspace_presentation.js)准备候选挂载时，由 [Canvas 适配器](../../src/app/workspace_canvas_backend.js)调用同一个 `resolveRenderBackend`。按下表从上到下取首个匹配项。

| 条件 | 结果 |
| --- | --- |
| 最终图仍是 `search-first` | 保留索引占位页，无原理图后端 |
| 无图、无 `scene.readDisplayScene` 或旧 `simple-layered` 几何 | 保留现有空态或 SVG 兼容路径 |
| 用户通过菜单、URL 或远程命令显式选择 SVG / Canvas | 优先使用指定后端，Canvas 运行期故障按第 3 节处理 |
| Auto，缺省模式或 `whole`、`focused`，含叠加当前模块路径的情况 | 按最终显示图规模选择 |
| Auto，`cross-hierarchy-path` 或 Live Provider 的 `provider-path` | 同一规模规则，验证分组框、边界及路径报告 |
| Auto，独立 `hierarchy-overview` 或其他未知模式 | 维持 SVG。AIG 保持独立 SVG 流程 |

- [本地查询](../../src/domains/netlist/netlist_view_query.js)从 Search-first 或 Hierarchy Overview 发起当前模块路径时，可得到带 `graph.path` 的 Whole 图。[Live 查询](../../src/app/provider_workspace_query.js)另有路径模式。以结果图为准，不能仅按工具栏文字或原始会话模式选择。
- **节点数 N** 取 `workspace.graph.nodes.length`，计入投影后的边界、Hub、Join 等。[Focused 默认探索预算](../../src/foundation/view_policy.js)为 512 个节点，投影可能增加图元。保持探索预算、路径限制和 Search-first 规则不变。
- **物理线段数 S** 优先累加非空 `wireRoutes` 各项的 `segments.length`。无路由表时按每条边的 `max(0, points.length - 1)` 累加，缺失点集计零。不能用边数、完整源图规模、路径报告或屏幕内的图元数近似。
- 当 `N > N₀ || S > S₀` 时选择 Canvas，两个指标均未超过阈值时选择 SVG。先查 N，再逐项累加 S，超过即可停止。完整计数留给测试。不得为 Auto 提前构建 DisplayScene、扫描 DOM 或重新查询和布局。
- Single 与 Compare A/B 各自计算，双侧更新一起提交。路径 Apply、清除、更换 roots、切换 Buses/Bits、历史恢复等产生新图时重新选择。缩放、平移、选择、容器 resize 期间保持后端。Renderer 偏好不写入 Session、Golden 或历史。
- `0.25 / 0.65` 是文字和图形细节切换倍率，1,500 个可见项是 Canvas 手势预览条件。三者不参与 Auto 判定。

## 3. 实施顺序与退出条件

| 阶段 | 交付内容 | 完成标志 |
| --- | --- | --- |
| P0　复现与测量 | 将第 1 节场景加入浏览器测试，补齐小图、大图、两侧不同规模和真实 Auto 的观测 | 可重现旧策略，区分查询、布局、挂载、手势和恢复的耗时 |
| P1　回退与交互 | 修复挂载身份、异常回退，核对标签命中和 Compare 导出 | 下列失败场景、点击与导出断言通过，原有浏览器对照测试恢复通过 |
| P2　选择策略 | 在共享策略中拆开适用范围与两个阈值，按第 4 节评估候选 | 边界单测、真实界面和远程入口一致，得到每组候选的受影响样本表 |
| P3　验证与交付 | 按第 5 节复测，确定默认值并更新用户文档 | 有明确采用或保留原策略的结论，附每组结果、失败项和复测命令 |

### P1 先处理的可靠性问题

**Canvas 上下文丢失。** 已复现直接用 Canvas 导入设计后派发 `contextlost` 未切到 SVG；同页手动 SVG → Canvas 后再触发可以回退。原浏览器对照用例还在 Undo/Redo 后的回退环节超时。两条路径都要覆盖。

1. 检查 [Single 挂载](../../src/app/workspace_render_controller.js)传入的目标文档、修订、会话和模块身份。[导入](../../src/app/import_candidate.js)和[历史候选](../../src/app/history_view_candidate.js)的 `viewportData` 可能只有相机信息。将目标身份与相机分开传递，参考 [Compare 每侧的上下文](../../src/app/compare_workspace_controller.js)。禁止从即将被替换的旧视图补身份或删除过期检查。
2. 验证首次导入、Focused、Show Path、Undo/Redo、Compare 和手动切换。直接对刚提交的实际 Canvas 注入故障，避免先手动切换掩盖问题。确认回退后图仍可交互，选区、镜头、路径报告和另一侧均保留。
3. 区分初始化失败、绘制失败、挂载后丢失上下文和 SVG 回退失败。准备中任一侧失败且无法恢复时保留旧双侧。已失效的 Canvas 若连 SVG 也无法恢复，明确报告失败并验证可重新选择后端，不能声称失效画布可用。
4. [Debug 拖动](../../src/app/adjusted_canvas.js)目前报告 `adjust.move-failed`，原[对照测试](../../tests/e2e/canvas_backend_parity_e2e.mjs)等待 `Render failed` 和 `render.mount-failed`。先核对异常归属，再对齐断言，继续校验原异常栈、单次记录、旧图与 Undo/Redo，不延长超时。

**读图与导出。** 在普通可读倍率，补测节点、引脚、总线抽头、线身以及偏离线身的标签。标签复用已有的 net/edge 身份，在空间索引缩小范围后验证实际文字区域。核对 [Compare 单侧 SVG 导出](../../src/ui/schematic_export_highlights.js)中的匹配、不匹配、对侧对应高亮、本侧选区和 Mapping。比较同一提交状态的导出文件，逐字节核对。Canvas 总览色块、手势中复用上一帧、逐对象悬停提示差异单列记录。提供悬停提示可独立评估，保留手动 SVG。

**错误与取消。** 按[日志规范第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求)由所属操作记录一次。Canvas 失败尝试降级时记录 `render.canvas`、适用的 `render.canvas-context-lost`、`render.canvas-prepare-failed` 或 `render.canvas-paint-failed`、`fallbackBackend=svg`。单独核对回退本身的异常、手动切换失败和保留状态。检查 `details.error` 的 stack/cause、可用的文档修订、会话、模块、侧别、请求及 provider。实际展开 Log 并与导出的 JSONL 逐条比对。主动取消、被替换、旧挂载迟到事件和正常空路径不报错，不覆盖新图。日志接收器抛错不得影响原始结果。

## 4. 阈值实验

### 4.1 对照组

| 组 | Auto 范围 | 节点阈值 | 线段阈值 | 预期 `dp_020 → y_out` | 目的 |
| --- | --- | ---: | ---: | --- | --- |
| A | 当前普通 Whole | 2,000 | 15,000 | SVG | 旧版本基线 |
| B | 第 2 节全部适用视图 | 2,000 | 15,000 | SVG | 只测扩大范围 |
| C | 同 B | 1,000 | 8,000 | Canvas | 首测候选 |
| D | 同 B | 1,500 | 12,000 | Canvas | 更保守的候选 |
| E | 同 B | 1,000 | 15,000 | Canvas | 只降低节点阈值 |
| F | 同 B | 2,000 | 8,000 | Canvas | 只降低线段阈值 |

先对同图强制 SVG、Canvas 成对测量，再用实测 N、S 离线计算各组会切换哪些样本。复用同一批观测，不为每一组重复布局。对旧版本和入围方案另跑真实 Auto。实验配置只进入测试，产品维持单一策略，不增加用户设置或按文件名分支。

### 4.2 样本与断言

| 样本 | 必查内容 |
| --- | --- |
| Whole | 合成 1K、4K，完整 `dp_020`、`sop_015`。另造稀疏多节点图和少节点高连线密度图，分别只超过节点阈值或只超过线段阈值。按最终计数分组 |
| Focused | 大模块的浅层小邻域、多 roots、边界密集及高扇出图。记录是否截断。小子图应保留 SVG，不放宽预算凑规模 |
| Show Path | 第 1 节整端口查询、单 bit 或限定起点的小查询、Focused 叠加路径、跨层分组、无路径、清除和重新 Apply。检查实际规模、路径成员、起终点及级数 |
| Compare 与 Live | A 大 B 小、交换两侧、双大、双小、单侧改路径、同步缩放与跨侧定位。覆盖 Live 同层、跨层、局部查询和旧回调 |
| 边界与例外 | 对每组阈值分别测 -1、相等、+1，另一维固定在阈值内。再测双超、无路由表、节点/边/路由乱序、显式选择、未知模式、占位页及旧档 |

例如 C 组下，`(1000, 8000)` 用 SVG，`(1001, 8000)` 和 `(1000, 8001)` 用 Canvas。真实样本无法恰好压线时，用 [策略单测](../../tests/unit/render_backend_policy.test.js)精确构造边界。真实浏览器只接受实际测得的计数。

### 4.3 运行方法

直接运行现有[前端基准](../../tests/e2e/frontend_interaction_performance.mjs)会强制 SVG。以下命令在已配置浏览器的 Linux 工作区复测现有 Whole 双后端基线。

```sh
NGB_CANVAS_BASELINE=1 NGB_CANVAS_BACKEND_PAIR=1 NGB_INTERACTION_RUNS=5 npm run benchmark:frontend
```

需要扩展[挂载观测器](../../tests/e2e/canvas_baseline_observer.mjs)和基准。原 Whole 样本保留点击 Whole 的步骤，新增样本通过 UI 进入目标视图，等待对应查询提交。记录用户偏好、预期后端、实际挂载容器的 `data-render-backend`、回退原因和图身份。将基准中写死的旧阈值改为独立测试表，另行核对真实挂载。只在已显示的对象中选取点击目标，避免取样时意外扩大 Focused。

1. 固定提交、输入 SHA-256、模式、roots、端点、默认 `DEFAULT_LAYOUT_PROVIDER_ID`、实际 provider、浏览器、OS、窗口和 DPR。保留显式 provider 覆盖。配对两侧使用相同图几何、相机和点击目标。记录机器负载，使用新页面上下文，交替先运行的后端。
2. 每后端预热 1 轮，正式测 5 轮。节点和多段线网各点击 20 次，Fit 后平移与缩放各 3 秒，另测放大阅读。分别记录查询/布局、冷 Scene、挂载开始至提交、Apply 至报告可用、点击反馈、帧间隔、停止后恢复、长任务、DOM 和 JS 堆。交互过程中不新建布局任务、不替换整图、不逐帧保存。
3. 报告每轮有效输入数、帧数、P50/P95、最长输入间隔和跨轮中位数。慢到输入稀少的轮次保留为卡顿证据。零有效样本、命中对象不一致、异常回退、超时或页面报错时标记失败，保留日志并返回非零。以相同快照再跑一组确认方向。

### 4.4 如何决定采用哪组

- 先排除功能、回退和原有硬指标不通过的方案。分开评估原有大图、会从 SVG 改为 Canvas 的图，以及保留 SVG 的小图。禁止用全体平均值掩盖某一类回归。
- 对 `dp_020 → y_out` 使用真实 Auto，要求实际挂载 Canvas。每轮分别计算平移和缩放帧间隔 P95，再取五轮的中位数。两次同机复测中，两项都应优于强制 SVG。
- **新增实验判据草案**　先用旧策略的重复测量估计自然波动，在候选测试前固定判据。建议对每个新切换样本比较挂载、节点点击、线网点击、平移、缩放和恢复。挂载取五轮中位数，其他指标取五轮 P95 的中位数。同一指标在两次复测中均改善至少 20% 才认定有收益。若任一指标两次均退化超过 10% 且绝对增加超过 5 ms，则淘汰该候选。差异落入自然波动范围时标为证据不足。
- 同样覆盖卡顿样本时，优先保留更多流畅小图使用 SVG 的方案。若只有一种复杂度指标有稳定收益，优先只调整该项。若所有方案均失败或证据不足，保留 A 并给出未达标样本和下一轮实验，不引入特例。

## 5. 验收、文档与回退

- **专项测试**　覆盖 `render_backend_policy`、`workspace_canvas_backend`、`workspace_presentation_context`、`renderer_preference`、`workspace_candidate_render`、`schematic_mapping_export`。浏览器覆盖双后端一致性、细节分级与回退、视觉语义、当前层和跨层路径、Compare、Live、Debug 与远程 `display renderer`。核对 50 个探针及新增线标签、跨层目标，要求同一目标和 Inspector 结果一致。
- **原性能要求**　沿用 [AC-07 至 AC-09](eda_platform_acceptance_criteria_2026_12.md)。Canvas 挂载 DOM ≤ 8，`sop_015` 初次挂载 < 1,500 ms。Windows Chrome 4K Whole 的节点及线网点击 P95 < 25 ms、持续平移/缩放帧间隔 P95 < 20 ms、恢复 < 50 ms、Fit 连续平移 3 秒阻塞 < 20 ms。核对 DPR 1、1.25、1.5、2 和五次重载释放。远端 Linux 结果单列，不代替 Windows；已存在的未达标项也要保留。
- **实现后的仓库验证**　在 `mfs-remote` 隔离目录运行 `npm test`、`npm run test:architecture`、`npm run test:docs`、`npm run benchmark`、双后端与真实 Auto 浏览器基准。影响综合图的渲染变更执行 `npm run test:mapped-cases`，须有 47/47 严格全图和 282/282 三阶段 × Bus/Bits，原 45,000 ms、无 fallback、硬违规为零。按[发布验收](../release_acceptance.md)配置数据，缺失即失败。Windows 专项在 Windows 验证，发布输入变化时执行 `npm run release:windows` 并核对离线资源及 ELK 许可。
- **记录与发布**　测试明细、失败日志与每轮数据留在远端 `dc_runs/`。仓库记录采用的规则、各视图实际计数、样本后端迁移表、同机前后对照、未通过项和命令。切换默认值时同步[设计规范](../DESIGN_SPEC.md)、[使用指南](../guide/04-layout-routing-and-adjust.md)和适用的验收条目，保留旧测量记录。
- **回退**　将扩大范围与调整数值分别提交。若新范围或数值引发回归，可单独撤回对应策略及预期，保留独立的异常恢复修复。复测旧的普通 Whole、路径、Focused 和显式覆盖。用户可随时在 Settings → Display → Renderer 临时指定后端，无需迁移存档。

## 6. 2026-12-12 实施记录

### 判定依据

用 Settings 的 Auto 打开 `dp_020_mapped.v`，从 Search-first 直接给输出端口 `y_out` 加 End，Starts 为空。浏览器记录实际挂载、布局后节点和物理线段。下表来自各样本的显示图。A–F 由独立实验表推算，**S** 表示 SVG，**C** 表示 Canvas 2D。实际挂载另用 Single、Compare 和 Live 验证。

| 样本 | N | S | A | B | C | D | E | F |
| --- | ---: | ---: | :-: | :-: | :-: | :-: | :-: | :-: |
| 1K Whole | 1,030 | 1,153 | S | S | C | S | C | S |
| 密集 Whole | 411 | 10,008 | S | S | C | S | S | C |
| 4K Whole | 4,102 | 4,225 | C | C | C | C | C | C |
| `sop_015` Whole | 3,956 | 40,792 | C | C | C | C | C | C |
| `dp_020` Whole | 3,792 | 44,144 | C | C | C | C | C | C |
| 1K Focused，`tap_0` | 4 | 5 | S | S | S | S | S | S |
| `dp_020` Focused，`clk` | 1,542 | 3,079 | S | S | C | C | C | S |
| `dp_020` Show Path，`y_out` | 1,738 | 12,627 | S | S | C | C | C | C |
| `dp_020` Focused，`clk` 和 `rst_n` 上叠加 `y_out` | 1,433 | 4,102 | S | S | C | S | C | S |
| Compare 左侧 `wide_a` 全图 → `z0` | 1,008 → 4 | 756 → 3 | S→S | S→S | C→S | S→S | C→S | S→S |
| Compare 右侧 `wide_b` 整树路径 | 1,024 | 1,533 | S | S | C | S | C | S |

`clk` 单根和双根均触发 Focused 截断，边界投影让显示图超过 512 个节点。路径报告的节点与线网汇总也受总线、边界投影影响。用相同端点重新 Apply 时，整条路径和 Focused 的逻辑节点与边集合、325 个自动起点、64 个终点和级数逐项相同。清除路径后恢复先前的全图或多根邻域。只按报告计数会选错后端。

### 浏览器对照

Windows 10 x64、Chrome 158.0.8127.37 无头、1440 × 900、DPR 1、默认 AnchorLayered（`native-layered`）、Buses。每后端预热 1 轮、实测 5 轮，顺序交替。每轮新建上下文并冷导入，节点与多段线网各真实点击 20 次，Fit 后平移与缩放各 3 秒。表内单位为 ms，挂载列是中位数，其他列为每轮 P95 的中位数。选区和恢复使用实际输入到渲染后第二个动画帧的代理值。不同样本的进程有并行运行，绝对时间受负载影响。判断时按第 4.4 节对同一样本两次比较，保留低输入频率的卡顿轮次。

| 样本与批次 | 后端 | 挂载 | 节点 | 线网 | 平移 | 缩放 | 平移恢复 | 缩放恢复 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| y_out ① | SVG | 861.9 | 307.6 | 529.8 | 158.8 | 176.5 | 158.0 | 352.2 |
| y_out ① | Canvas | 74.8 | 15.7 | 29.3 | 6.0 | 6.0 | 9.9 | 46.7 |
| y_out ② | SVG | 1107.5 | 407.7 | 752.3 | 188.2 | 229.4 | 170.2 | 381.7 |
| y_out ② | Canvas | 116.0 | 21.3 | 38.6 | 6.0 | 6.0 | 8.7 | 50.7 |
| clk ① | SVG | 506.9 | 207.4 | 237.5 | 6.0 | 6.0 | 20.6 | 172.4 |
| clk ① | Canvas | 84.3 | 18.9 | 34.6 | 6.0 | 6.0 | 15.3 | 51.9 |
| clk ② | SVG | 561.9 | 217.4 | 220.8 | 6.0 | 6.0 | 19.7 | 173.2 |
| clk ② | Canvas | 108.7 | 21.5 | 39.4 | 6.0 | 11.7 | 17.0 | 56.2 |
| 1K ① | SVG | 204.9 | 20.1 | 71.8 | 6.0 | 6.0 | 11.3 | 168.9 |
| 1K ① | Canvas | 16.0 | 10.8 | 11.9 | 6.0 | 6.0 | 10.5 | 41.3 |
| 1K ② | SVG | 205.1 | 17.8 | 67.4 | 6.0 | 6.0 | 9.2 | 167.8 |
| 1K ② | Canvas | 14.6 | 10.9 | 11.0 | 6.0 | 6.0 | 9.5 | 41.4 |
| 密集 ① | SVG | 910.4 | 61.0 | 281.7 | 123.5 | 105.9 | 146.5 | 288.0 |
| 密集 ① | Canvas | 105.3 | 16.4 | 24.5 | 6.0 | 6.0 | 8.3 | 43.8 |
| 密集 ② | SVG | 902.5 | 59.6 | 289.5 | 117.6 | 100.1 | 137.9 | 278.2 |
| 密集 ② | Canvas | 107.8 | 15.4 | 24.5 | 6.0 | 6.0 | 8.4 | 43.9 |
| dp_020 全图 ① | SVG | 4957.0 | 334.8 | 1352.5 | 23.6 | 88.2 | 207.4 | 378.4 |
| dp_020 全图 ① | Canvas | 564.8 | 21.8 | 75.9 | 6.0 | 6.0 | 9.3 | 62.1 |
| dp_020 全图 ② | SVG | 3711.4 | 207.3 | 1001.4 | 23.5 | 58.9 | 165.8 | 277.8 |
| dp_020 全图 ② | Canvas | 446.6 | 14.6 | 60.3 | 6.0 | 6.0 | 9.4 | 56.4 |
| 4K | SVG | 949.3 | 83.6 | 300.0 | 6.1 | 23.7 | 44.3 | 198.3 |
| 4K | Canvas | 53.8 | 12.4 | 17.5 | 6.0 | 6.0 | 9.1 | 41.6 |
| sop_015 | SVG | 3103.6 | 226.6 | 834.7 | 23.6 | 70.5 | 177.3 | 275.3 |
| sop_015 | Canvas | 310.4 | 17.0 | 40.3 | 6.0 | 6.0 | 9.1 | 63.9 |

**结论**　A、B 在指定路径上都选 SVG。D 会漏掉 1K 和密集样本，E 会漏掉密集样本，F 会漏掉 1K 和高扇出 Focused。只有 C 在这四个有重复对照的切换样本上都使用 Canvas。四个样本在两次对照中挂载与点选均改善超过 20%。`clk` 第二组的缩放从 6.0 升至 11.7 ms，第一组没有该退化。没有同一指标连续两组退化超过 10% 且绝对增加超过 5 ms。小型 Focused 仍是 SVG，未更改 512 节点探索预算、1,500 项预览条件或 0.25 / 0.65 细节倍率。阈值为实测候选中覆盖最好的选择，并不保证每台机器的最优分界。

**真实 Auto**　`dp_020 → y_out` 的几何 SHA-256、点击目标 `cell:_3186_` 与 `clk` 在配对组内和两次复测间一致。第 1 组强制 SVG 每轮只收到 13–15 次滚轮输入，Canvas 收到 70–74 次。旧 Auto 直接挂载 SVG，5 轮平移 / 缩放为 176.5 / 205.7 ms。与第 1 组强制 SVG 相比，帧间隔有约 11% / 17% 浮动。候选 C 使用 Auto 两次分别为 6.0 / 6.0 和 6.0 / 6.0 ms。两次 Apply 到报告可用中位数为 8.09 和 7.26 秒，其中布局为 6.41 和 5.71 秒。旧 Auto 同项为 7.19 和 4.84 秒。负载下的总等待没有稳定缩短，选择后端的改善主要在挂载和交互。

**交付版本复验**　提交 `19735cad` 后移除策略注入，保留页面默认 Auto。下表 20 轮均实际挂载 Canvas，未触发回退。原始报告见 `windows/official_auto/report.json`。指定路径的 Apply 到报告可用中位数为 5.68 秒，查询、布局、Scene 编译的中位数分别为 200 ms、4.44 秒和 73 ms。不同阶段的中位数独立计算，另有投影、测量、线程传递和 UI 开销。

| 最终默认 Auto | 挂载 | 节点 | 线网 | 平移 | 缩放 | 平移恢复 | 缩放恢复 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Show Path，`y_out` | 72.0 | 15.4 | 28.1 | 6.0 | 6.0 | 7.9 | 46.7 |
| Focused，`clk` | 67.0 | 15.3 | 28.5 | 6.0 | 6.0 | 13.2 | 46.7 |
| 1K | 19.7 | 8.2 | 10.9 | 6.0 | 6.0 | 14.0 | 41.4 |
| 密集 | 96.4 | 13.5 | 21.9 | 6.0 | 6.0 | 10.1 | 43.4 |

### 回归与边界

- [路径浏览器测试](../../tests/e2e/renderer_auto_path_e2e.mjs)和 [Compare 测试](../../tests/e2e/renderer_auto_compare_e2e.mjs)分别核对真实挂载与独立预期。Compare 覆盖交换、同步缩放、跨侧定位和单侧路径切换。Live 的 2,101 单元全图使用 Canvas，局部路径回到 SVG，清除后恢复 Canvas。小型跨层查询走 SVG，另用手动 Canvas 验证重复叶实例的命中、分组和 Inspector。大规模 Provider 与跨层的阈值边界由单测构造。
- 首次导入、历史恢复、Focused、Show Path、Compare 都直接注入上下文丢失。替换失败后支持重选 Canvas。SVG 已挂载但高亮刷新异常时，记录独立的 `render.canvas-fallback-refresh-failed` 警告。日志检查包括旧回调、取消、原始异常栈和原因、侧别、修订、会话、可用的 job、Process Log 详情及 JSONL。
- 原 50 个探针全部一致。可读倍率下的线标签按实际文字矩形命中，测量异常时保留线身命中。Compare 的 Show Path 导出和 Live Mapping 双侧导出逐字节相同。Canvas 总览仍简化形状，手势中可临时复用上一帧，逐元素悬停提示仍可手动选 SVG。
- Windows Chrome 4K Auto 的 100 次节点与 100 次多段线网点选合并 P95 分别 11.0 / 11.6 ms，平移和缩放帧间隔均 6 ms，平移和缩放恢复 P95 为 11.0 / 41.4 ms，平移阻塞 0 ms，挂载 5 个 DOM。原缩放恢复 P95 为 129.8 ms。Canvas 单独显示时，在绘制后的 24 ms 空闲期恢复像素，保留原 96 ms 事务等待和确认帧。已有保存任务也必须等手势释放。混合 Compare 保留统一的延后恢复。`sop_015` 5 轮 Auto 首次挂载最大 343.7 ms。DPR 1、1.25、1.5、2 和五次重载释放检查通过。
- Linux 原严格全图运行中 `dp_003`、`dp_018`、`dp_019`、`dp_020`、`sop_004` 超过 45 秒，服务器 96 逻辑核，负载一度超过 100。旧策略清除整端口路径的浏览器用例也超时，Windows 上旧策略与候选均通过。未调整门限。Windows 隔离副本按原清单重定位文件，核对 141 个输入对应的 RTL、Verilog、JSON 以及 Liberty、Yosys SHA-256。原清单哈希见[发布验收](../release_acceptance.md)。
- 试验中发现两种测量误差。切换细节时插入并移除的零尺寸 CSS 样式探针单列计数，挂载根节点移除仍判失败。相机比较考虑 SVG viewBox 的单精度读数，保留图几何 SHA-256 和点选目标精确比较。相机绝对容差过严的失败轮未用于汇总，修正后整组重跑。
- 两份 Windows 验证副本均按原 45,000 ms 上限通过 `npm run test:mapped-cases`，严格全图 47/47、硬违规为零，完整三阶段 282/282、Bus 和 Bits 各 141，无 fallback。最终 C 副本的 608 个运行时文件与交付代码哈希一致。Linux 执行 `npm test`，3,809 通过、0 失败，仅跳过 macOS 专用的 Apple lsof 检查。架构检查 600 个模块、1,692 条依赖，无未解析引用、越层或循环。大图基准、Show Path、Live、Debug、远程导航的 renderer 命令与非法参数测试通过。
- 实验原始输出位于 `mfs-remote` 的 `/home/wzh/my_code/netlistGraphBuilder/renderer_rollout_wIpmrIM1/dc_runs/`。Windows 原始报告保存在该目录的 `windows/`。无头 Linux 的阅读倍率对照只用于核对真实输入、测量与命中，Windows 性能数据单独汇总。离线验证 ZIP 的 SHA-256 为 `979cdf034bf48507b4074d1f37e6f0e99fb7de3b39a77f3203c75fa60cc735ff`。已核验 ZIP 内前端、布局指南与 ELK 许可，未发布。
- 视图范围提交 `5f509eb4`，阈值提交 `19735cad`。单独撤回阈值可恢复 B。撤回两项可恢复 A。回退时同步调整独立预期与用户指南，保留 Canvas 恢复、命中和导出修复。

### 复测入口

安装环境、阶段输入与离线包约束沿用[发布验收说明](../release_acceptance.md)。以下为已配置 Chrome 和 Playwright 的 Bash 示例。每组性能命令在同一机器重复两次，保留各自的结果目录。默认从 `DEFAULT_LAYOUT_PROVIDER_ID` 读取布局引擎，也可通过 `NGB_INTERACTION_PROVIDER` 明确指定。统计以每个样本实际的 `preference`、`mountedBackend`、`choices` 和 `medianOfRoundP95Ms` 为准。

```sh
npm test
npm run test:architecture
npm run test:docs
npm run benchmark
npm run test:mapped-cases
npm run test:show-path-browser
npm run test:live-provider
NGB_CHROME_BINARY="$NGB_CHROME" NGB_TEST_GROUPS=navigation npm run test:remote-full
for test in renderer_auto_path renderer_auto_compare canvas_backend_parity canvas_recovery \
  canvas_wire_label_hit compare_svg_export_parity canvas_lod_and_fallback canvas_visual_semantics \
  cross_hierarchy_path debug_editing
do
  node "tests/e2e/${test}_e2e.mjs" || exit 1
done

export NGB_CANVAS_BASELINE=1 NGB_INTERACTION_RUNS=5
export NGB_INTERACTION_CASES=path:datapath/dp_020_mapped.v,focused:datapath/dp_020_mapped.v,netlist_1024,dense_384
NGB_CANVAS_BACKEND_PAIR=1 npm run benchmark:frontend
NGB_CANVAS_BACKEND=auto npm run benchmark:frontend
NGB_INTERACTION_CASES=path:datapath/dp_020_mapped.v NGB_AUTO_POLICY=A NGB_CANVAS_BACKEND=auto npm run benchmark:frontend
NGB_INTERACTION_CASES=netlist_4096,mapped:datapath/dp_020_mapped.v,mapped:sop/sop_015_mapped.v NGB_CANVAS_BACKEND_PAIR=1 npm run benchmark:frontend
NGB_INTERACTION_CASES=focused_1024,netlist_1024,dense_384 NGB_INTERACTION_READING=1 NGB_CANVAS_BACKEND_PAIR=1 npm run benchmark:frontend
```

`NGB_AUTO_POLICY=A…F` 只供测试在独立页面里注入一组参数，不设置时按实际产品代码执行。普通页面、Session、Golden、历史和远程协议均未增加参数。Windows 使用带独立后缀的 `npm run release:windows -- -PackageSuffix renderer-auto-1212 -SkipTests` 核对离线资源，单测另在 Linux 执行。此包只用于本次验证。
