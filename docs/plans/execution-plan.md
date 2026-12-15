# ELK-inspired Simple layout and routing execution plan

## 2026-12-15 运行限制与参数调整计划

- LIM-P、00、01（completed）。[运行限制计划](runtime_limits_and_calibration_2026_12.md)覆盖 67 项与补项 A。冻结 `4be62805` 和清单，11 份输入或库、25 种配置、固定名单及实际首轮重放均已核对。
- 2026-12-16 按用户决定停止百万门专项。已列为[已知限制](../../CHANGELOG.md)，原计划中的分片、独测、配对、模拟交互和整图不再安排。保留已经产生的代码、测试及结论，不作为常规产品验收门槛。
- LIM-02 常规基线、LIM-10（completed）。在 `7bec7a1b` 上 23 组发布验收、严格 47/47 和完整矩阵 282/282 通过。独立复跑、前端基准、四项浏览器检查与同一提交的 Windows 离线冒烟通过。只作本地验证，未发布。
- LIM-03、04、06、09（reviewed）。两轮检视处理区间证据、实际路由策略、细节计数与工具输出计量。具体修改、反例、回退条件和待验证项见[执行报告](../reports/runtime_limits_execution_2026_12.md)。
- LIM-05、07（completed）。45 对构树实验和 12 张图的 Join 质量对照支持保留原实现、100000 条记录、64 条重布预算和原候选顺序。LIM-08（stopped）不再继续。

## 2026-12-15 总线信号身份与属性继承实施

按[重构计划](bus_signal_identity_and_attributes_refactor_2026_12.md)完成基线、位序与属性隔离、端点身份、Inspector、跨视图定位及交付复核。每阶段两轮检视与修复记录见该计划。正式发布验收和 Windows 快照校验绑定同一候选提交。

## 2026-12-15 总线信号身份与属性继承调研

1. 在 `82bd98a4` 上区分赋值目标、位序、显示主干与声明注释，复核单独和串联的 Split、Join。
2. 用小样例核查选中结果，按三阶段语料清点可能受影响的总线，与 Design Vision 的公开资料对照。分别记录实测、推断和待验证项。
3. 交付调研与分阶段重构计划，核查文档链接。此次不实施运行时改动。

已交付[调研报告](../research/bus_signal_identity_and_attributes_2026_12.md)和[重构计划](bus_signal_identity_and_attributes_refactor_2026_12.md)。复验结果见[工作日志](../progress/work-log.md)。S0–S5 为后续工程任务。

## 2026-12-15 C++ 与 Tcl 联合交接

1. 在内嵌 Tcl 中驱动真实 Yosys 插件与浏览器，验证正反向操作、原生选区、失效来源和停止。
2. 逐段执行[Tcl 教程](../design/internal_ngb_tcl_tutorial.md)，结合 P0–P8 编写[T0–T7 计划](internal_ngb_tcl_ai_implementation.md)，按节点保留双轮复测证据。
3. 按[统一说明](../design/internal_ngb_handoff.md)从提交生成离线材料，独立解压复验。参考链路、内部适配与整仓发布分别签收。

## 2026-12-15 内部 NGB 插件开发交接

1. 用当前协议、C++ 核心、启动器和工作台核对内部迁移边界。提供无需 Yosys SDK 的最小宿主，实际验证首次发布、失败保留、历史读、淘汰与浏览器刷新。
2. 交付内部 AI 可直接执行的分阶段计划，明确真实宿主证据、失败与恢复、原性能门槛及两轮复核提交规则。
3. 复核开发者入口、示例代码与相对链接，记录本仓验证范围。内部私有仓的实施、上线与签收由内部环境另行记录。

## 2026-12-12 Yosys 性能与 Overview 两项例外收口

- 用户要求继续真正解决两项例外，原阈值不变；按[受控优化计划](yosys_cpp_performance_followup_2026_12.md)执行 YPF-00–07，每节点两轮检视/修复/复测/commit。
- 基线 `5523b2ed`；先固定原样 profile，再并行优化 Overview 有界准备与可选 C++ 数据面，最后至少5轮连续原公平端到端测量每轮查询p50改善>50%。
- 起始远端隔离目录 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_perf_followup_20261212`；后续b6/2ae/6fe冻结目录及各批原始证据路径见收口记录，旧失败/基准保留；用户未跟踪 QA/frontend 资料不纳入提交。
- 已按原门槛收口：C++6fe90843完整五轮查询p50改善50.243733–55.123847%，每轮严格>50%；Overview原50ms与完整单测通过；47设计三阶段141输入/Bus-Bits282项在b6和2ae各整轮通过。613275d7观测修复完成32项focused和两轮真实浏览器（含提交后），同一插件/原阈值/旧失败保留，最小性能裕量与冻结源码组合详见[收口记录](../progress/yosys_cpp_performance_followup_2026_12.md)。后续并行frontend不纳入这些验收点，未推送。

## 2026-12-11 Yosys C++ 进程内参考插件

- 用户授权按 [详细计划](yosys_cpp_inprocess_plugin_plan_2026_12.md) 完成 YCP-00–05，并在每个节点做两轮代码检视、修复、复测和本地 commit；不推送。
- 顺序：计划细化 → 无宿主 C++17 骨架及 HTTP → RTLIL 提取/命令入口 → 历史快照/映射 → 真实综合、浏览器、并发、安全与性能证据 → 内部迁移手册。
- 所有新增实现及可选脚本限制在 `examples/yosys_adapter/cpp_plugin/`，不增加默认运行时依赖。保留用户未跟踪 QA 文档。
- 使用 project-lifecycle 与 linux-ssh-workspace；编译/测试在 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_plugin_20261211`；YCP-00–05 参考实现与功能验收已完成，各节点两轮检视后提交；门禁与性能例外见[执行记录](../progress/yosys_cpp_plugin_execution_2026_12.md)。
- YCP-01/02 已独立提交 `16687696` / `7ca853e5`；YCP-03 完成两轮检视及最后增量复核，Release/ASan/UBSan/TSan 各 3/3，通过真实优化快照/Compare/50 路混合并发，取消修复后实测 0ms。进入 YCP-04 浏览器与性能验收；默认 npm 的原 Overview 50ms 失败保留，Windows 单文件轻量复验通过，未改阈值。
- YCP-03/04 已提交 `e4c88ee1` / `25917014`；实际浏览器 Pin 导航、SVG/Canvas Snapshot Compare、busy/stale 保留视图与 Log/JSONL 通过；性能两轮50.72%/48.24%查询p50改善，未稳定达到50%目标。YCP-05 迁移手册双轮一致性检视、全新无SDK quickstart3/3、最终架构/文档1503 links均通过，完成本轮参考交付，不推送。

## 2026-12-11 EDA 平台 Phase 4–5 续行

- 依据用户指定的三份 `eda_platform_*_2026_12.md` 计划续行；Phase 0–3 已合入，当前从 WP-13 开始。独立分支 `codex/eda-platform-phase4-5`，按 WP 独立验收及提交。
- 顺序：WP-13 选区事件流；可并行 WP-14 公共契约；随后 WP-15 安全代理/客户端/IR、WP-16 Mock 与时序新鲜度、WP-16b 可选 Yosys 参考适配、WP-17 开源 Compare 与接入说明、WP-18 扩展契约。私有 Adapter 由内部仓库独立签收。
- 每个工作包执行两轮代码检视、修复和复验；未满足 AC 的项目保持未完成，记录精确限制，不能仅凭单测通过签收整个 Phase。
- 验证在 `/home/wzh/my_code/netlistGraphBuilder/eda_platform_phase4_20261211` 隔离快照运行，完整日志/构建/临时数据留远端；本地仅轻量检查与必要 Windows 发布验证。
- WP-13 失败矩阵：非法/缺失凭证与非回环拒绝；断线释放/限频诊断；发布失败保留画布、原异常进入 `workbench.events`；关闭/取消及旧文档定时器不误报、不迟到发布；JSONL 脱敏验证。WP-14 纯校验错误携带字段路径，由后续操作边界记录一次。
- 开始状态：工作树只有三份用户未跟踪计划；保留原内容，不混入无关文件。下一次记录应填写实现、两轮审查、验证命令/退出码及提交。
- WP-13 两轮检视、三宿主事件/浏览器、Tcl/native、远程协议和 Windows 离线构建均完成；全单测 3170 通过/1 跳过，架构/文档通过。工作包证据与限制见 [Phase 4 执行记录](eda_platform_phase4_execution_2026_12.md)。WP-14 独立验收后提交，WP-15 准备中，整个 Phase 4 尚未签收。
- WP-14 已提交 `5e034aa6`；WP-15 两轮检视和最终门禁完成（3220 单测通过/1 跳过、mapped47/47/违规0、三规模基准 routed/违规0、三宿主浏览器、CTest10/10、Windows 构建及 EXE 代理冒烟）。继续 WP-16 全工作流与 WP-16b 可选参考 Adapter；整个 Phase 4 尚未签收。用户追加要求先完成开源侧，私有 Adapter 不作为本轮前置条件。

- WP-16 两轮独立检视与平台复验完成：单测3404通过/1跳过、mapped47/47/违规0、三规模基准routed、三宿主真实9stage、glibc2.17/CTest10/10与Tcl8.5/8.6快捷浏览器链、Windows隔离包/实际EXE均通过。继续WP-16b及WP-17开源Snapshot Compare；原始证据见阶段执行记录。

- WP-16b 已提交 `61bfa645`；完整历史 Compare 已经实际 Yosys `proc@3 → abc@6` 验证，13 个结构映射组、2 个 restructured，保留原 SVG/Canvas/Tcl 链且不伪造 STA。WP-18 预留设计/DTO 契约已独立提交 `4be39cb8`，不代表运行时工具服务已交付。
- WP-17 开源实现完成两轮独立检视修复。Node/Python/Native actual UI 各9阶段、Node从SVG/Canvas后端导出的4份独立SVG、默认AC-16 Node9阶段和glibc2.17/Windows最终平台包验证已通过；详细证据见[Phase 4–5执行记录](eda_platform_phase4_execution_2026_12.md)。
- 最终完整单测按AGENTS远端容量例外在Windows完成：3538 tests/3521 pass/17 skip/0 fail，75.603s。Linux两轮3532 pass/1 fail/1 skip，唯一原Overview 50ms断言84.11ms；远端独立/固定CPU仍超限、同fixture本机cold23.165ms，服务器高竞争负载证据及原失败保留，未修改runtime/fixture/阈值。Linux平台特有测试已通过。
- 最后清理诊断修复 4 项先红后绿，29/29＋view 9/9，通过旧 scope/once/取消/日志 sink 故障验证；最终三宿主各9/9。Windows full-node mapped 47/47、违规0，三规模各3轮 benchmark routed/违规0（423.0/1507.9/3583.2ms）；架构552/1524、文档1456 links均零违规/缺链。远程mapped 3项45s超时及Overview失败按容量例外原样保留。开源Phase4–5随本次WP-17提交签收，原生CMake维护测试在host Clang14＋GCC11标准库下保持原90/120s限制通过，兼容环境原超时记录保留；见阶段记录。

## 2026-11-12 UI 工作台改造

当前用户授权按 [UI 工作台改造计划](ui_workbench_redesign.md) 持续完成 U0–U8。
此项仅调整工作台与交互，下面的布局研究记录保留为历史；Simple 冻结继续有效。
U0 已完成远端基线：1061/1061 单测、workbench/Liberty/process-log 浏览器通过。
U1–U7 已完成；U8 自动化验收与离线构建通过，Windows 人工 GUI/缩放矩阵未核验。
面板隐藏追补后为1099/1099单测；UI专项9/9、mapped47/47、Linux CTest6/6及Windows发布冒烟通过。
v1.4.0发布快照再次通过1099项单测、UI专项9/9、架构零违规、Linux CTest6/6与Windows打包冒烟；
新版README、教程、升级说明和双平台离线附件随本次版本交付。
完整结果与限制见UI计划末尾；计算与测试目录为
`/home/wzh/my_code/netlistGraphBuilder/ui_workbench_redesign_20261112`。

Final acceptance (2026-10-15): human accepted the last three mapped strata (sop001/eq006/dp002).
The agreed H08 layout/routing milestone is complete, including visual, original47 strict gates,
808 unit tests and Windows offline verification. Conclusion is restricted to declared flat-graph support
and this acceptance corpus; no universal ELK equivalence, performance stability or default promotion.
Runtime52a93b92 and the1.1.0 ZIP remain unchanged. Entries below preserve pre-signoff history.

Latest product checkpoint (2026-10-15): human accepted11 mechanism scenes. H08 now owns the existing
experimental Native registry; Simple stays default.22 legacy files are test-only references, excluded
from src/release. Actual Single/Compare, isolated overrides/Reset, SVG and H08 session restore passed.
Windows1.1.0 locally built/tested, not externally published. Final product runtime52a93b92 passed original
47/45000ms/no-collapse/hard0 (max41897ms, sampled heap1137MiB),807 core/integration tests.
Mapped small/medium/large final visual review remains explicit; use anchor_acceptance_checklist.md.
Older checkpoints below are historical rather than current cutover blockers.

Latest H08 checkpoint: fixed static package/phase integration complete. Runtime8c24f7d7 passed frozen
original47/45000ms/no-collapse/hard0;802 core/integration tests,804 after non-runtime review-tool tests.
Six product and11 drawable mechanism geometry/SVG identical. Earlier timeouts retained. Await the
requested user visual decision before UI/Windows cutover; use anchor_acceptance_checklist.md next.

## H08 acceptance continuation

Wire the extracted mechanisms through a fixed versioned H08 profile, leaving baseline phase behavior
and Simple default intact. Normalize group hints at entry, snapshot them before async observation,
record a separate profile/hint digest, preserve full input provenance and structural ordering digest.
P3 uses explicit internal sweep context; P5 enables exact physical-anchor adjacency explicitly.
Keep research probes runnable as controls. Gate static entry against frozen six-product geometry/SVG,
full phase differential, permutations/cancellation, full units, original47/45s/no-collapse and benchmark.
Only after those pass, replace the experimental Native registry entry via the shared adapter, validate
Single/Compare/overrides/export/cancellation in-browser and build/test the Windows offline package.
Do not delete the legacy engine or claim all-scene ELK visual parity without the remaining visual review.

Static-entry first gate failed46/47 (dp020 timeout); unpinned and four-core-affinity research/static
controls both timed out at45000ms. Preserve all failures. One existing phase-timing run identified P3
18.4s (plus P1~2s/P2~8.4s), not a static-only failure. Before changing runtime performance, capture
the complete actual P3 input through the research loader, verify capture semantics, then profile that
unchanged full input. No onPhase tracing, graph reduction, validator omission or timeout increase.

Full P3 capture:41079 nodes/93556 ports/46782 edges, all inter_layer. V8 Map lookup25%,
inLayerScore5.4% own plus callers; full phase18.1s. Preregister exact zero-score fast path:
only frozen node/port data and frozen own-data inter_layer kinds qualify; validate scratch map/list
identity, length and every member before skipping a mathematically zero in-layer score. Mutable,
accessor or changed scratch input retains original computation. Freeze full old counter/P3 references
and compare all scores, full actual P3 output, mutation cases, complete phase evidence and six SVGs.
Also replace P1's ids.find first-member scans with ordinal min-heaps preserving exact first-node
selection and all decisions; freeze old P1 and compare full outputs. No ordering/scoring/search changes.

## H08 static extraction — 2026-10-15

First extract the exact physical-anchor scratch adjacency rule into a dependency-free runtime module;
the research compiler delegates to the same implementation. Preserve grouping keys, exact coordinate
equality, default string ordering and star-link insertion order. Invalid input uses P5 diagnostics.
This does not enable the policy in the production provider or change the package contract/version.
Also extract the exact existing structural ordering digest, retaining full canonical provenance digest;
the research entry re-exports the static function, with an identity assertion preventing duplication.
Verify focused boundary tests and the complete unit suite remotely before proceeding to P0/P3 and
shared measurement extraction. Full H08 geometry/SVG, original 47-case and offline release gates
remain required for the eventual static provider; the prior research pass is not a release pass.

Next, share the measured layer-width/local-x calculation between P5 and the P3 group-band forecast.
Keep P5's exact arithmetic/port-incidence semantics; the forecast still prepares port geometry and
retains its explicit self-loop/merged-column exclusions. Do not broaden H08 supported scope silently.
Verify margins, disconnected nodes, multi-edge ports, permutations and the six byte-identical products.

Continuation: extract implicit endpoint identity, band forecasting, group scoring/candidates and sweep
units into static runtime modules with phase-local diagnostics. Research entry points re-export the
same functions, retaining the controlled dynamic compiler for differential evidence. No changes to P3
search, candidate budget, scoring tuples, band tolerance or package defaults in this extraction.
Verify shared function identity, malformed inputs, existing group mechanisms, full units, six complete
H08 products and frozen original47. The complete static policy/entry remains a separate integration gate.

Updated: 2026-09-18. Branch: `master`; next implementation branch: `dev`.

This plan tracks the work requested for improving the built-in Simple provider, using ELK Layered as a
quality reference while preserving the repository's offline, dependency-light fallback and shared
routing contracts. The primary acceptance view is `eq_012`, Focused on net `clk`, with fanin depth 1 and
fanout depth 1. No fixture name, instance name, or absolute-coordinate special cases are permitted.

| ID | Phase | Objective and planned action | Inputs / dependencies | Expected output and acceptance | Risk | Status | Last update |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ELK-S01 | Baseline | Reproduce the exact eq012 Focused view under Simple and ELK; capture hard violations, routing status, quality metrics, topology and screenshots/geometry where practical. | `eq_012_mapped.v`, existing workspace/query pipeline, current `master` baseline carried into `dev` | Reproducible commands and metrics recorded in `docs/experiments/eq012-simple-elk-baseline.md`; existing failures classified without changing code | Existing tests may encode stale failure budgets; async ELK needs a controlled runner | complete | 2026-09-15 |
| ELK-S02 | Research | Inspect vendored ELK 0.11.1 integration and upstream ELK Layered implementation/docs for layering, crossing minimization, node placement, ports and orthogonal edge routing. Distinguish observed implementation facts from inference. | Vendored source, official Eclipse ELK sources/documentation | `docs/research/elk-layered-layout-routing.md` contains pinned sources, algorithm map, applicable mechanisms and rejected/non-transferable parts | Bundled JS is compiled; upstream code/version mapping may differ | complete | 2026-09-15 |
| ELK-S03 | Design | Convert the baseline and research into a bounded, deterministic Simple-provider design with explicit hard/soft goals and testable stages. | ELK-S01, ELK-S02, current routing remediation records | Roadmap records falsifiable hypotheses, metrics, complexity bounds, implementation order and stop conditions | A cosmetic placement change may expose insufficient route capacity | complete | 2026-09-15 |
| ELK-S04 | Proper layered graph | Add explicit reversible cycle orientation, minimal-span layering, physical-net-aware long-edge carriers, and atomic join-back before aesthetic placement work. Keep incomplete stages opt-in. | ELK-S03, physical-net grouping, shared validator | Both acceptance scenarios pass hard routing gates; every carrier segment spans one column; full unit suite remains green | Per-logical-edge dummies can explode lanes; partial phases can invalidate legacy routing | completed | 2026-09-18 |
| ELK-S05 | Routing | Integrate placement-aware channel/lane planning and bounded routing changes needed to eliminate eq012 unroutable output without weakening hard validation. | ELK-S03/04, shared orthogonal contract, segment indexes, physical-net routing | eq012 target view has zero missing/disconnected routes and zero hard layout violations; route search remains bounded | Full mapped corpus contains known historical failures and may require additional general fixes | completed | 2026-09-18 |
| ELK-S06 | Verification | Run focused tests, layout determinism/fixtures, full unit suite, mapped cases with no collapse, benchmark, and visual browser comparison. | ELK-S04/05 | Required suites and exact results recorded; regressions fixed or explicitly blocked, not hidden by budgets | Remote/browser environments may need adaptation | completed | 2026-09-18 |
| ELK-S07 | Delivery | Review diff, commit only task-owned paths on `dev`, merge the completed branch into `master`, and verify final status. | All prior steps completed | Reviewable commits; `master` contains the verified implementation while preserving `.vscode/settings.json` as user-owned | Merge must not include unrelated local edits | completed | 2026-09-18 |
| ELK-S08 | Visual baseline | Freeze branch/symmetry/whitespace/net-regularity diagnostics and same-viewport browser evidence for `_1471_` 3/3. | Current Simple/ELK comparison runner and positioned graphs | Metrics can reject a centered tight stack and identify ELK's multi-layer branch grouping | Aggregate metrics may hide local DFF packing | completed | 2026-09-18 |
| ELK-S09 | Branch model | Build deterministic multi-layer branch decomposition over the layered graph and physical carriers. | ELK-S08, reversible layering, carrier ownership | Stable branch blocks and sibling order under permutations; no fixture identity | Shared/cross-branch nodes need explicit ownership | completed | 2026-09-18 |
| ELK-S10 | Symmetric placement | Allocate vertical slack between branch blocks around a root spine instead of minimum-gap column packing. | ELK-S09 | `_1471_` right-side DFFs form readable branch-aligned groups; symmetry metrics improve toward ELK | Height may grow or routing channels may tighten | completed | 2026-09-18 |
| ELK-S11 | Regular routing | Reserve branch trunks/channels and enforce consistent H-V-H taps through existing bounded validation. | ELK-S09/10, shared router/validator | Regular sibling routes, 0 missing and 0 hard violations, bounded outer fallback | Placement and routing objectives may conflict | completed | 2026-09-18 |
| ELK-S12 | Strict acceptance | Run focused, determinism, full, mapped, benchmark and same-viewport browser review; deliver only if visual gate passes. | ELK-S08 through S11 | Machine gates plus visibly orderly/symmetric `_1471_`; otherwise remain in progress | Numerical pass must not substitute for visual failure | completed | 2026-09-18 |

## Current acceptance contract

- Primary graph: `tests/fixtures/mapped/equal/eq_012_mapped.v`.
- Scenario A: root net `clk`, Focused, fanin depth `1`, fanout depth `1`.
- Scenario B: root cell `_1471_`, Focused, fanin depth `3`, fanout depth `3`.
- Both scenarios use full graph semantics (no group collapse).
- Golden reference: ELK Layered quality and visual balance, not byte-for-byte coordinates or routes.
- Hard gate: all displayed targets are connected; no `missing-route`, `wire-route-disconnected`, node-body
  crossing, wrong-side attachment, non-orthogonal segment, or foreign-net collinear overlap.
- Soft comparison: balanced layer centers, reduced top-origin bias, fewer crossings/bends/outer detours,
  compact but readable bounds, and deterministic geometry under input permutations.
- Complexity gate: no graph-size-proportional candidate retry budget, all-pairs route scan, or fixture-specific
  condition. Candidate and lane limits remain named policy values.
- Strict visual gate for Scenario B: the right-side DFFs and their data logic must form coherent multi-layer
  branch blocks with balanced whitespace and regular trunks/taps. A centered minimum-gap DFF stack is a
  failure even when bounds, routability and aggregate score pass.
- Detailed next-round design and stopping rules: `docs/plans/elk-symmetric-branch-development.md`.

## Plan-change rule

Any material change to scope or algorithm will be recorded here before implementation and explained in
`docs/progress/work-log.md`, including evidence, rejected alternatives and impact on the acceptance contract.

## Native Layered ELK-style routing continuation — 2026-09-21

The user requested a clean routing implementation based on a dedicated ELK routing study. The current
Native candidate/channel router is not an implementation base for this continuation.

| ID | Phase | Objective and planned action | Inputs / dependencies | Expected output and acceptance | Risk | Status | Last update |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NLR-R01 | Research | Trace ELK orthogonal hyperedge routing, splitting, slot numbering, bend generation and long-edge joining at the pinned source commit. | Vendored elkjs 0.11.1, `/home/wzh/open_source/elk-research-28e5173` | Source-verified routing section in `docs/research/elk-layered-layout-routing.md`; facts separated from Native adaptations | ELK's pairwise dependency graph is not scalable enough to copy | completed | 2026-09-21 |
| NLR-P01 | Planning | Replace NLD-07/08 with a standalone Native ELK-style router plan, including module boundaries, complexity limits, rollout, removal of the old router and exact gates. | NLR-R01, current Native evidence, shared validator | `docs/plans/native_layered_development.md` contains NLR-00 through NLR-12 and explicitly retires the old candidate path | A compatibility bridge could accidentally preserve the old abstraction | completed | 2026-09-21 |
| NLR-I01 | Implementation | Execute NLR-00 through NLR-12 in dependency order. | Approved integrated plan | New router is the only Native automatic routing path; focused, mapped, benchmark and browser gates pass | Dense dependency sets, split geometry and port-side variants | in progress; correctness passes, performance paused, NLR-12 visual gate failed and Simple remains default | 2026-09-24 |
| NLR-V02 | Visual diagnosis | Add `sop_015`, Focused `_5426_`, and compare how ELK versus Native separates the exclusive `_5404_` S-input tree and `_5404_` fanin subtrees. | Same source/query, Native structure packing, vendored ELK evidence | Scenario is reproducible; ownership/order/placement evidence identifies the first stage that loses tree separation; any follow-up is topology-based | Shared nodes or dummy anchors may make visual trees differ from naïve connectivity components | completed; Native nested-tree gap is 32 px versus ELK 124 px | 2026-09-24 |
| NLR-V03 | Nested tree placement | Replace one-hop Focused ownership with recursive exclusive-subtree blocks that coexist with proper-layer dummies and BK alignment. | NLR-V02, `sop_015/_5426_` TODO gate | Nested exclusive trees reserve topology-derived whitespace without duplicating shared nodes; eq012 and mapped correctness remain green | Naïve subtree movement can break layer order or inflate height | completed as a failed experiment; 96 px local gap passed but whole drawing remained far below ELK | 2026-09-24 |
| ELK-R02 | Source audit | Re-read the pinned ELK Layered implementation phase by phase, including configuration, cycle breaking, network-simplex layering, layer-sweep ordering, port distribution and BK placement. | ELK commit `28e5173243cab0cf4e2c9816c803bc0d5c47ab24`, vendored elkjs 0.11.1, sop015/eq012 evidence | Source-linked algorithm contract separating exact ELK behavior, project adaptations and unsupported scope | Reading isolated classes without processor ordering can produce another incomplete imitation | completed | 2026-09-24 |
| ELK-R03 | Routing source audit | Re-read the complete ELK orthogonal P5 path: boundary iteration, hyperedge construction, dependencies, cycle handling, splitting, slot assignment, bend/junction generation, layer x projection and long-edge restoration. | Same pinned commit; P1-P4 source audit | Source-linked routing contract with no presumption that the current Native router is reusable | Prior routing research focused on correctness and may have missed visual-order semantics | completed | 2026-09-24 |
| ELK-P02 | Clean replacement plan | Design a replacement Native P1-P5 pipeline from the ELK source audit; identify modules to delete and define phase-local oracles before implementation. | ELK-R02/R03, current Native implementation audit | Reviewable plan with dependencies, vertical slices, falsifiable gates, rollback points and no parameter-tuning phase | A broad rewrite can leave two competing implementations or silently reuse invalid abstractions | completed; awaiting review | 2026-09-24 |
| ELK-P03 | Process hardening | Add executable upstream phase snapshots, corpus design, schema review, reference-vs-production differential gates, visual protocol and atomic deletion/rollback before implementation. | ELK-P02 review | ER-04 cannot start until G0-G3 artifacts exist; later phases cannot hide earlier mismatches | A detailed algorithm plan without executable phase evidence can still produce another approximation | completed; implementation entry remains closed | 2026-09-24 |
| ELK-G0 | Scope and provenance gate | Close the replacement boundary, pinned-source provenance, licensing mode and independent-reimplementation vocabulary audit. | ELK-R02/R03, ELK-P02/P03 | A durable G0 checklist names the exact upstream revision, source-reading method, replacement scope and no-copy rule | Ambiguous provenance could contaminate the new implementation or preserve old Native abstractions | completed | 2026-09-25 |
| ELK-G1 | Executable phase oracle | Build a pinned upstream harness with complete phase snapshots and P3/P4/P5 probes. | ELK-G0, remote Java/Maven environment | Reproducible complete graphs and internal-decision evidence; fine-grained gaps resolved at their owning phase review | Processor boundaries alone hide candidate and routing decisions | completed; six graphs including actual sop015 Focused, split probe, deterministic JUnit 4/4 | 2026-10-09 |
| ELK-G2 | Stratified parity corpus | Define synthetic mechanism cases, focused product cases and mapped regressions in a machine-readable manifest. | Source audit, sop015/eq012 evidence | Every ELK mechanism and project boundary has a named case, expected phase evidence and deterministic identity | A large mapped case alone cannot localize the first divergent phase | completed; 18 cases/54 mechanisms | 2026-10-05 |
| ELK-G3 | Phase contracts | Freeze versioned P0-P5 IR contracts, ownership rules, invariants, snapshot schema and diagnostics before implementation. | ELK-G1 schema, ELK-G2 corpus | Reviewed design document plus machine-readable snapshot schema; ER-04 entry can open only after all four gates close | Underspecified boundary semantics would move repair logic between phases | completed; contract 1.0.0/schema 1.1.0 | 2026-10-05 |
| ELK-G1A | Stratified oracle expansion | Run the same pinned P1-P5 white-box harness on minimal chain and fork/join graphs before product cases. | ELK-G1 smoke oracle and schema 1.1.0 | Explicit manifest graph/digest, deterministic phase snapshots, source-to-dummy lineage checks, first-divergence-ready evidence | Hardcoded smoke assumptions may masquerade as general phase behavior | completed; chain/diamond and corrected dummy lineage validated twice | 2026-10-08 |
| ELK-G1B | Mechanism and Focused input oracle | Verify long-edge, fixed-port fanout and actual sop015 Focused provider input in the pinned phase harness. Product visual comparison remains ER-10/13. | ELK-G1A, focused fixture definitions | Deterministic complete snapshots and exact node/port/logical/physical lineage for the scoped entry cases | Synthetic graph success may not transfer to real netlist semantics | completed; six graphs and critical-split probe, JUnit 4/4 twice | 2026-10-09 |
| ELK-ER04 | New layered IR and P1 | Implement immutable canonical nodes/ports/edges and weighted greedy cycle orientation with stable ties under the frozen contract. | G0-G3, phase oracle | Phase parity, DAG and lossless reverse/self-loop identities, permutations, isolated package architecture | A stable tie adaptation may select a different valid feedback set from seeded ELK | completed; six upstream oracles and 671/671 unit tests | 2026-10-09 |
| ELK-ER05 | Network Simplex layering | Implement feasible tight trees, cut values, stable exchanges, subtree peeling and optimality-preserving balancing. | ELK-ER04, pinned P2 evidence | Bounded exhaustive reference and phase objective/rank-profile parity including sop015 | Equal-cost tree bases can differ; exhausted iterations must stop with a diagnostic | in_progress | 2026-10-09 |

## ELK 水平验收后续计划（2026-10-11 建立，2026-10-12 执行）

上表保留历史阶段记录；计划建立时 contract 1.1.0/package 0.2.0，单元 718/718、冻结全图 46/47。
2026-10-12 Q04 修复后正式全图仍 46/47、dp020 超过原 45 秒；最终独立完整单元 728/728。
性能继续暂停，未完成 ER-10，未切换 provider、删除旧算法或发布。

| ID | 阶段 | 目标、输入与计划动作 | 产物与验收 | 风险 | 状态 | 更新日期 |
| --- | --- | --- | --- | --- | --- | --- |
| ELK-QP01 | 计划 | 根据源码审计、相位契约、现有 18-case manifest 和真实工作日志，落盘后续质量验收路线 | 独立中文计划含稳定任务 ID、可证伪假设、视觉协议、硬/软门禁、性能暂停与交付依赖；九个文档/工具引用目标存在 | 将局部通过误写为达到 ELK 水平，或隐式重开性能 | completed（仅文档，Q01 尚未执行） | 2026-10-11 |

详细工作包统一维护在 [ELK 水平验收与后续开发计划](elk_level_acceptance_plan.md)，不在此复制算法细节。

| ID | 阶段 | 目标、输入与计划动作 | 产物与验收 | 风险 | 状态 | 更新日期 |
| --- | --- | --- | --- | --- | --- | --- |
| ELK-Q01 | 基线冻结 | 审计 18-case 的可执行输入与相位证据；对当前源码/工具/语料保存真实 SHA-256，核对远端快照 | 逐场景缺口、当前 hash 清单、冻结质量协议；历史 hash 缺失标为未记录；新增软指标只观察 | 运行中改代码导致混合版本 | completed | 2026-10-12 |
| ELK-Q02 | 覆盖扩展 | 按 Q01 清单补齐 test-only 合成输入和同输入对照 runner，不修改生产布局 | 11 合成图和 3 mapped 零硬违规；三个 Focused 新冻结及 mapped 整体审查待补 | 局部截图当成整体通过 | in_progress | 2026-10-12 |
| ELK-Q03 | 首个分歧定位 | dp002 同边折点 8/50、SOP015 P3 layer order 分歧；先记录并核对 pinned upstream 相位 | 原始反例、可证伪假设、首个 owning phase 与同输入来源；证据不足不改算法 | 合法 tie 被误判为 bug | in_progress | 2026-10-12 |
| ELK-Q04-D03 | 受控 BK 修复 | same-pre-P4 四候选与 primary source 证明 threshold first-edge 需消费 P3 port order | 最小反例、四候选全字段匹配、727/727 unit、17 可绘制场景零硬违规；47 worker 46/47、dp020 原 45 秒超时；benchmark 暂停 | 单项语义修复被夸大成整体 ELK 水平 | 功能修复已复核；质量总收口未完成 | 2026-10-12 |
| ELK-Q03-D01-P3 | 固定前置图隔离排序 | 使用真实 dp002 upstream pre-P3、exact ranks/ports/initial order，对照 crossing counter 与候选 P3→merge→P4 长链 | counter 46821 匹配；相同 upstream input 全部 attempts 链同高，H05 否定；H06 固定实际 ranks/seed 拆隐式身份消除 20 高度，source 证据确认 adapter ownership | canonical/implicit port 适配造成伪分歧 | completed（隔离与准入证据，不是 D01 关闭） | 2026-10-12 |
| ELK-Q04-D01 | 隐式端口适配试验 | 每个无声明端口的 logical endpoint 独立身份，显式引脚仍共享；不改点坐标、policy、超时或 validator | 19/20 focused；六产品硬违规零、reset 50→4，但 EQ1471 15>13、dp002 线长翻倍；失败方案保留，47 worker 未准入 | P4 同高不保证 P5 合法或整体更好 | completed（未接纳，已回退；D01 未关闭） | 2026-10-12 |
| ELK-Q03-D04 | 显示元数据排序隔离 | 按现有身份契约只替换六 oracle 的 displayName，冻结 IDs/测量/端口/边/policy；比较 P1/ranks/P3 | 同拓扑 P0/P1/P2 完全相同；smoke layers 0/1/2、SOP layer 3 顺序变化；完整 inputDigest 被错误消费为 P3 seed | 种子合法差异与显示名违规混淆 | completed（诊断准入，不是修复） | 2026-10-12 |
| ELK-Q04-D04 | 结构排序 key | 先版本化 P0 ordering digest 与 P3 消费语义，完整 provenance digest 保留 metadata；不混入隐式端口变化 | 名称隔离/完整几何/reference 通过，23/24；EQ1471 15>13，未准入后续，试验保存后回退 | seed 变化可能引入其他软退步 | completed（未接纳；D04 仍打开） | 2026-10-12 |
| ELK-Q03-EQ1471 | 实际排序相位证据 | 捕获 actual EQ1471 同输入并运行 pinned upstream 完整 processor oracle；对齐 ranks/ports/order 后解释 15/13 | 实际 oracle/JUnit 6/6、identities 通过；P1/ranks 相同，exact pre-P3 40215/39860；BK 四高度一致但 3 y 未匹配；独立 unit 732/732 | 上游与浏览器参考混用，或合法 tie 被误判缺项 | in_progress（补直接 threshold 事件与初始化单变量，不准入修复） | 2026-10-12 |
| ELK-Q03-EQ1471-BK | 直接阈值事件 | 固定 actual pre-P4 图，记录 ELK threshold/pick/deferred/move 决策和候选对应事件；先验证观测不改布局 | 十图主快照不变，JUnit 6/6；同 port tie 回放恢复17369事件及四候选全部字段，原三 y归零；独立 unit737/737，生产tie保持 | sorted incidence 集合被误当实际选边顺序；observer 改行为 | completed（归因，不是生产修复或质量总验收） | 2026-10-12 |
| ELK-Q03-EQ1471-P3 | 初始化单变量 | 固定actual ranks/随机键；八组组合与四组normal/dummy控制 | 几何0；有效变化仅hub同位普通端口，source创建顺序/native ID合法tie；39860仍11层异；495文件冻结738/738，12组provenance复跑不变；后续核对sweep决策 | 相同交叉数被误认为相同布局；复制创建顺序破坏determinism | in_progress（初始化与同位tie归因完成，P3过程/质量未完） | 2026-10-12 |
| ELK-Q03-P3-WORKING | attempt工作顺序 | 完整源码+attempt-start见证；own dataURL控制两处恢复，生产不改 | phase40215→39885；三Focused+三mapped+11synthetic hard0，EQ软退步/dp最大折点52，局部视觉无改善证据；499文件冻结740/740；报告完整 | source控制差异不等于产品改善 | completed（诊断试验，未准入生产） | 2026-10-12 |
| ELK-Q03-MERGE | merge边界归因 | 完整source否定endpoint-only猜测；same preceding processor核对semantic lineage/几何 | 三scheduled匹配、三absent拒绝；EQ0/dp886全匹配；504文件冻结743/743，无生产改动 | 将alias端口差异误归因于merge | completed（诊断排除，不是整体质量通过） | 2026-10-12 |
| ELK-Q03-D01-KEY | 端口身份/key隔离 | 原失败implicit身份公式，natural与baseline component key固定对照；生产不改 | natural恢复原试验；frozen EQ14>13、线长更长，key-only假设否定；三例两组hard0，504冻结743/743 | 隔离旧key被误当可部署修复 | completed（诊断，未准入生产） | 2026-10-12 |
| ELK-Q03-P3-RANDOM | 随机源ownership | 四组预定source ownership消融，JDK直接向量与rename/排列验证 | 三Focused各组hard0；SOP改善但三trial EQ14>13，combined失败未准入；509文件冻结745/745，postconstraint实际两图顺序不变；生产不改 | 合法adaptation被误称bug；挑策略/seed | completed（失败研究，不是D04修复） | 2026-10-12 |
| ELK-QP02-COHESION | 问题与方案 | 按用户“先列举问题解决方案然后持续开发”纳入统一P3连续性研究；生产契约尚不改 | 问题/证据/方案/准入/顺序文档完整，性能与交付限制保留 | 研究方案被当已修复或默认切UI | completed（方案，不是策略准入） | 2026-10-12 |
| ELK-C01-01 | P3连续性代理 | generic order-group run指标；同实际graph成员映射P3与最终y序，验证代理与immutable/排列 | 最小碎片反例、实际SOP/EQ一致性与差异，source-neutral可测试评分 | 代理数值不对应最终画面；读取query私有状态 | completed（研究scope受限，生产测量共享待定） | 2026-10-13 |
| ELK-C01-02 | 固定分组候选 | original/band-first/band-center三候选；固定成员槽位，不改rank/ports/非成员，crossings<=baseline和constraints准入 | bounded/immutable/排列反例，实际三个Focused全P5硬/软对照；仅research，失败不进生产 | 连续性改善牺牲布线/违反约束或私有geometry推断 | completed（三候选未改善；full-sweep研究另记） | 2026-10-13 |
| ELK-C01-03-FACTOR | 语义修复交互 | group-sweep、旧唯一定义结构key、旧implicit端点定义，2³预登记8组，仅研究 | SOP/EQ/dp002完整P5，key/port solo复现原失败、组合hard/EQ/线长决策；无随机搜索 | 只报最优组或恢复失败生产代码 | completed（8组全记录，slot组合未准入） | 2026-10-13 |
| ELK-C01-04-UNITS | 分组与单节点共同排序 | 已定位K/all分组交叉预算拒绝；审计ELK约束组barycenter与singleton混排 | 固定一个新unit-sweep候选；成员组与非成员singleton共同按barycenter排序，不再锁非成员槽位；原约束和cross预算不变，最小反例/排列及G/K/P四组合 | 私有结构识别、增加候选搜索、放宽交叉门禁、牺牲全图几何 | completed（研究假设成立，组合未生产准入） | 2026-10-13 |
| ELK-C01-05-REVIEW | 研究组合扩展验证 | C01-04四组合EQ均0，SOP既有门禁/硬通过 | 扩展rename/排列、11合成+三个Focused+三mapped、同尺度整体/四分支/根窗口；明确未生产、性能及用户视觉门禁 | 把工具单测或碎片0当产品完成；遗漏线长/物理线代价 | completed（研究复核39/47失败，不是用户视觉签收） | 2026-10-13 |
| ELK-H07-FANOUT | 隐式端点高扇出代价隔离 | C01-05发现clk物理线大幅退步，组合不准入 | 固定baseline/K/P/K+P四格，同次input/measure/完整physical质量；定位首个结构分歧后再登记修复 | 忽略时钟退步、按fixture分流、回退错误语义或随机搜索 | completed（P主导，H08桥接规则独立研究） | 2026-10-13 |
| ELK-H08-ANCHOR | 同物理锚点布线共享研究 | H07中K线长不变、P主导clk宽度/物理线退步；P5组件仅按port identity连通 | 仅P5同node/side/精确local anchor/同physicalNet连通别名，保留P0-P4身份；一个固定generic研究策略，同P4对照/反例/全质量 | 误合不同net或位置、跨层修补、绕过validator、源等价夸大 | completed（研究运行43/47，不准入生产） | 2026-10-13 |
| ELK-H08-ADMIT | 新策略正式准入 | H08研究结果、同尺度用户视觉与原47门禁 | 最新ea0bb197原47/45s/no-collapse/hard全部通过，六产品完整几何/SVG与签收H08相同；进入版本化共享测量及P0/P3/P5静态模块；保留前轮sop004超时 | 用研究编译器冒充离线包，绕过47或扩大视觉签收范围 | in_progress（静态正式化待实现，未切UI） | 2026-10-13 |
| ELK-T02-PROFILE | 四超时原worker采样 | 用户在询问是否恢复四超时/必要验证后回复持续开发；按该范围继续 | 原H08 worker/no-collapse/hard、45s有界V8采样，533文件冻结；三个P2热点，eq011主要P5长ID候选比较；不启用全量phase快照 | 采样成本被当基线、提高timer、无证据优化或改变结果 | completed（诊断，不是门禁通过） | 2026-10-13 |
| ELK-T03-FIX | 证据驱动热点修复 | T02明确owning boundary | P2/P3/P5表示优化完整旧实现差分；unit770/770，六产品完整几何/SVG与H08相同，指定视觉签收继承；最新冻结全图45/47，dp020/sop014原45s超时，已完成硬0 | 隐性跳校验、混用研究和生产身份、只跑失败四例 | in_progress（两超时仍未准入） | 2026-10-13 |
| ELK-T04-INDEX | 同网校验候选分组 | sop014既有校验计时证据 | Linuxunit782/782；六产品完整几何/SVG与H08相同；原47/45s冻结46/47，仅dp020超时、完成硬0，sop01427874ms通过；正常benchmark1024/4096/8192硬0 | 同网去重遗漏反向近轴硬冲突、缓存动态owner、把微测当门禁 | completed（等价改动已复核，整体47仍未通过） | 2026-10-13 |
| ELK-T05-VALIDATE | dp020尾段完整输入诊断 | T04只剩dp020，先核对adapter边界 | 最终校验捕获未取得；扩展计时定位physical build约9s、final校验约0.6s，纠正归因；完整11398edges物理线输入采样，Set主热点79.3%归物理树回溯，控制/783unit通过 | 独立phase成功冒充whole-worker通过、observer改变行为、capturing重负载混作基线 | completed（诊断转向物理树，不是47通过） | 2026-10-13 |
| ELK-T06-TRACE | 物理树回溯表示优化 | T05实际调用链证据，Dijkstra原逻辑保持 | 实际127269段全字段等价，unit785/785，六产品完整几何/SVG相同；ea0bb197正式46/47，dp02042159ms通过但sop004超时，正常benchmark硬0；前轮失败保留 | 改tie/parent/归属序，忽略gap/forest/cycle，缩图微测冒充全图 | in_progress（新超时待复核，不准入UI） | 2026-10-13 |
| ELK-T07-CONTROL | sop004新超时受控复核 | T06原47唯一超时变为sop004 | 精确URL旧tree消融控制/785unit；旧16309ms/新16722ms非telemetry一致；同ea0bb197原47冻结复验47/47，hard0、最大40236ms，前轮超时仍保留 | 将一对时钟归因于环境、只跑失败例、挑最优轮准入 | completed（最新完整门禁通过，不是稳定性能或交付总验收） | 2026-10-13 |

## 2026-11-10 Liberty 读取功能调研

本轮范围：创建开发分支，调研公开实现、工业工具公开行为和可用开源库；不进入运行时代码实现，不复用历史布局研究的未完成状态。

| ID | 计划 | 证据与验收 | 状态 |
| --- | --- | --- | --- |
| LIB-R01 | 检查工作区并创建 `codex/liberty-reader` | 基于 `a8a1a0e` 创建分支；保留所有既有未提交改动 | completed |
| LIB-R02 | 阅读现有推断/配置/领域边界，核查开源代码、许可证及公开工业文档 | 已形成 `docs/research/liberty_open_source_and_fixtures.md` 与 `docs/research/liberty_format_and_industry.md`；源码/元数据核查与未实测边界分开记录 | completed（调研，不是运行验证） |
| LIB-R03 | 收敛阶段 5 实施路线 | 已更新 `docs/STAGE_5_PLAN.md`：L0–L5、优先级/成本、库冲突、人工覆盖优先级、共享语义入口、失败回退与远端验收 | completed（路线，尚未实施） |
| LIB-R04 | 文档收尾与工作区核验 | 三份文档相对链接 15/15 存在；`git diff --check` 通过；分支正确，未提交/推送，用户文件保留 | completed |

## 2026-11-10 Liberty 首版编码与验证

用户在调研完成后授权详细计划并执行编码测试，范围见 [实施计划](liberty_reader_implementation.md)。

| ID | 计划 | 当前证据 | 状态 |
| --- | --- | --- | --- |
| LIB-I0 | 远端隔离基线 | HEAD 913/913；架构零违规 | completed |
| LIB-I1–I4 | reader、模型、共享推断、UI | 最终 926/926 单测；架构零违规；导入/取消/替换/卸载/Compare 浏览器通过 | completed |
| LIB-I5 | 真实库与产品回归 | Nangate/IHP 两角 303 cell、1111 pin 字段差分零；64 MiB 1.175s；47 无库图与 HEAD 相同；默认 mapped 两组均 24 例既有失败 | completed（验证完成，默认 mapped 非全绿） |
| LIB-I6 | 文档与交付 | 使用/架构/阶段状态与验证报告同步；Windows 包通过；45 文档链接与 diff 检查通过；未提交 | completed |

## 2026-11-10 Liberty 与重新综合网表闭环验证

用户要求重新取得对应库并综合，以生成的网表和同份库验证读取正确性。沿用 linux-ssh-workspace 和 project-lifecycle；不改变现有 47 份 fixtures 或上一轮原始记录。

| ID | 目标与输入 | 动作 / 验收条件 | 状态 |
| --- | --- | --- | --- |
| LIB-S01 | 固定 RTL、库与综合器 | 原 47 份 top.v；核对旧 Nangate 来源与新固定 SHA 的 Nangate/IHP；远端隔离工作区，记录源/库哈希和 Yosys 版本 | completed |
| LIB-S02 | 重新综合成对输入 | 两库各 47 例；首轮 90/94、4 超时；同输入单独复核 4/4（2–8s）；94 份完整配对产物，严格哈希合并并保留所有 attempts | completed |
| LIB-S03 | 独立语义与连接验证 | 全量 94/94、106324 cell、422000 pin 与 Yosys JSON 匹配；56 cell 类型接口零差异，264 真值行一致；错库/方向/连接负对照 3/3 拒绝 | completed |
| LIB-S04 | 产品输入验证与收尾 | 默认 45s 浏览器 6/6 导入、2/2 库 Compare、页面错误 0；926/926 单测；247 runtime 文件与本地相同；可复跑工具与最终报告保存，失败历史保留 | completed |

大型网表、综合日志、JSON、库及截图留在远端 dc_runs；本地只保留稳定测试脚本、计划与报告。先用代表用例验证流程再全量 94 例；本轮核验 lib/网表语义，不把 STA 或完整形式等价证明混作读取器验收。

收尾证据：[重新综合配对验证报告](../research/liberty_synthesis_validation.md)。本地另保存小型 JSON 摘要和两张 QA 截图到 ignored dc_runs；本轮没有运行时代码修改。

## 2026-11-15 AIG 主界面接入 P0–P5

- 依据：`docs/plans/aig_graphviz_integration.md`。用户授权持续执行至完成；Compare 与 Netlist→AIG 保持后续范围。
- P0：锁定当前 HEAD、默认 provider、Simple 冻结文件与测试基线；远端独立 baseline，不包含用户 `.vscode/settings.json` 改动。
- P1：独立 DOT/BLIF 结构解析、统一不可变模型、来源/极性/重复 AND 身份、分析和搜索；先通过专项边界与排列测试。
- P2：固定本地 Graphviz/Viz.js 分发、Worker 生命周期、曲线几何契约；验证真实 WASM 与离线资源。
- P3：稳定 DOT 投影、惰性 Scene、精确关键边/扇出/选区样式；验证同图及不重布局。
- P4：领域候选导入与原子提交、Open AIG、Navigator/Inspector、共享画布交互、导出与版本化恢复；跨领域能力隔离。
- P5：单元/架构、真实浏览器、47 mapped full graph、性能对照、Windows 发布构建与离线冒烟，更新实际文档。
- 测试与日志目录：`/home/wzh/my_code/netlistGraphBuilder/aig_integration_20261115/`；Windows 发布与本机必需冒烟例外。
- 当前状态：P0/P1/P2 执行中；每阶段证据补入工作日志后再标记完成。

### AIG P0–P5 完成记录（2026-11-15）

所有阶段完成，详细验收见 `docs/reports/aig_integration_acceptance.md`：P0网表基线；P1双格式生产模型/独立真值；P2离线Graphviz/Worker；P3曲线Scene/分析；P4工作台双侧栏/搜索/恢复；P5完整回归、性能、Windows与Linux离线包。512层压力链仍受20秒硬超时限制，作为明确边界保留。后续Compare/转换需求不变，Simple继续冻结。

## 2026-11-29 AIG Graphviz 视觉与性能基线

用户已确认：视觉与布局质量一致，允许坐标和曲线路径不同。问题定义见 `docs/problem/aig_layout_baseline.md`。不替换当前生产 AIG provider。

| ID | 目标 / 依赖 | 计划动作与预期产物 | 验收 / 风险 | 状态 |
| --- | --- | --- | --- | --- |
| AIG-B0 | 目标、语料、版本 / 用户要求 | 固定两种生产策略、已有 fixture、源代码哈希与远端隔离工作区 | 工作树含无关改动；保留并准确记录 | completed |
| AIG-B1 | 原样 Graphviz 基线 / B0 | 新增研究采集脚本，保存 DOT、geometry、生产 Scene SVG、指标、manifest、失败 JSONL | 42项尝试，39项完成、3项超时保留，完成项重复/排列通过 | completed |
| AIG-B2 | 开源与方法研究 / 问题定义 | 固定 ELK commit，逐阶段对应现有实现；单独保存源码/语料/论文调研 Markdown | 正交路由不视为样条等价；缺失源码审计已注明 | completed |
| AIG-B3 | 可信基线与路线 / B1,B2 | mfs-remote 运行、失败路径/正常测试、图册复核、结果与路线落盘 | 1708单测通过/1跳过；来源/算术/负对照及文档检查通过 | completed |

更新时间：2026-11-29（Asia/Shanghai）。大型 JSON/SVG/日志留在远端任务 dc_runs，仅小型摘要和预览复制回本地。

本轮追加 AIG-B0-D：用户要求更丰富的开源 BLIF 与曾对比的128位加法器。已收录9个官方EPFL原始BLIF（含128位adder）、许可证及manifest，全部两输入原字节、无转换。9例两模式18项，15完成、3超时保留；adder独立109向量算术检查通过。状态 completed。官方AIG与旧mockturtle副本字节相同；尚未确认此前某次聊天实际使用该文件，不混用历史耗时。全部结果见 [基线报告](../experiments/baseline.md)。

## 2026-11-29 AIG-E1 独立曲线后端原型

用户要求继续实现自研后端，重点对比128位adder。遵循 project-lifecycle、netlist-schematic 与 linux-ssh-workspace；实验入口隔离在 tools/research，不切换生产 provider，不修改 Simple 或其他聊天已暂存的代码。

| ID | 计划动作 | 验收与口径 | 状态 |
| --- | --- | --- | --- |
| E1-Q | 实现独立曲线展开、节点碰撞与交叉评价器 | 空间候选筛选、固定精度/预算；负对照；对两后端使用同一规则；区分近似筛查和严格证明 | completed |
| E1-P | 实现中性 measured DAG 到 curve-geometry.v1 的专用原型 | 按用户纠正以Graphviz源码为主要相位参考；固定预算、稳定排序、输入不变、原始身份/形状保留；相位时间及长边规模计数 | completed（研究实现，非完整dot移植） |
| E1-C | 远端隔离运行并与冻结 Graphviz 基线对照 | 全部已有语料两模式、重点adder；固定节点尺寸但不读取参考坐标/边；该阶段明确排除测量成本，不能当端到端加速 | completed（D5、D6、D9全42项及专项消融） |
| E1-V | 测试、图像复核、消融与结论 | 真实语义/排列/失败路径、npm test；记录所有质量失败，只有等质才讨论晋级；小结果本地、完整输出远端 | completed（评估完成，视觉未通过，拒绝晋级） |

本轮先交付可运行的研究后端和可信差分证据。若质量门槛失败，保留失败并定位具体相位，不因耗时较低而替换产品默认后端。

E1-P 受控修订：adder_v02证明Logic仅移动PI仍产生63885个dummy，排序耗时约521ms，未优于Graphviz。增加 `latest-feasible` 反向拓扑松弛（只对自由Logic View），所有内部节点依据后继最小层收紧跨度；保留 `input-only` 分层作为消融，Standard层约束不变。只验证这一主要假设，随后固定配置跑其余用例。独立评价初轮触发字符/候选预算，后续用统一、显式的更大离线预算复核两后端，初始incomplete证据保留。

E1-P 第二项受控修订：adder_v03的Logic降至381dummy/36.08ms，Graphviz同轮822.57ms，但交叉1741对643、共线1000，未通过质量筛查。固定分层/排序/坐标，只改端点策略：按相邻通道x排列源/目标附件，保留slot身份而不强制slot决定几何左右；同源多边分散接出，避免共享长竖直段。保留 `fixed` 附件策略作消融，完成后冻结配置跑全矩阵。

用户方向纠正（本轮后续）：AIG主要源码对照为 **Graphviz dot**；ELK是现有Netlist研究路线，不能假定其布局特征适用于AIG。撤回刚提出的优先ELK greedy/BK实施安排（未产生代码）。后续先取齐固定Graphviz16.1.0源码，逐相位核对rank/mincross/position/spline；现有v04仅保留为性能探索与质量失败对照。ELK调研不再决定AIG算法选型。

E1-D1 Graphviz源码相位实验：官方16.1.0源码已校验。adder输出rank审计显示候选与dot全部1405节点层分配一致、257层/381dummy；先只替换mincross近似阶段为源码所示的source/sink BFS初序、跨度加权中位数、双向扫层和相邻transpose。`orderingPolicy=prototype`、`transposePasses=0`作消融；transpose固定预算、稳定输入顺序，保留proxy与真实曲线交叉两项。不冒称完整dot移植：尚无NS坐标、merged virtual graph、polygon shortest path/样条拟合。

E1-D2 相位oracle准备：在远端以固定官方源码编译独立诊断工具，优先无源码补丁读取dot实际rank/order和布局结果，用于解释差异，不将native耗时当作WASM对比。源码原样留open_source，构建/日志/诊断入口留my_code。若必要依赖缺失先保存明确状态，不安装系统包；该项不阻断现有JS实验和完整回归。

E1-D3 坐标目标子空间实验：v05按dot mincross参考已达639交叉（dot643），但线长1.601倍、图中S弯仍明显。固定rank/order/层内间距，依dot辅助坐标的加权水平长度目标，先验证“整层平移”的可精确求解子空间：每相邻层取所有proper边 `x_source-x_target` 中位数为层位移差，再累加，最小化unit-weight水平L1，保留isotonic-only消融。此实验不等于完整NS坐标移植；评价实际曲线长度、图像和性能后决定是否保留。

E1-D4 AIG自由端点可见直线实验：v06整层平移使总线长比从1.601降至1.147，交叉保持639；局部图仍有强制竖向切线S弯。AIG生产DOT没有固定物理headport/tailport，因此试验“相邻层、非平行重复边、经实际形状/箭头避障验证的可见直线”；按中心连线裁切真实shape、箭头沿方向，仅安全候选替换，其他边保留通道曲线。共享空间索引+固定工作预算，独立评价器再验；保留corridor策略消融，不声称已实现通用polygon/funnel样条。

E1-D5 有界搜索收尾：v07全矩阵41/42完成，Standard adder的80139dummy使排序几乎耗尽50M总工作预算，随后坐标阶段失败。保持50M总上限，新增明确的30M排序搜索子预算；到限恢复已保存的最佳可行层序、标记searchTruncated并保留剩余预算完成坐标/路由。初始图/排序状态建立和总体资源错误仍失败，不把不完整几何伪装完成；增加恢复/确定性/日志证据测试，保留原失败。

E1-D6 曲线视觉修订（in_progress）：用户明确指出残留弯折曲线难看，当前局部图证实长边仍逐层强制竖直切线，形成阶梯式S弯。以Graphviz shortest-path/障碍约束为依据，固定已有rank/order/placement，先扩展有界可见直线候选到跨层唯一边；实际shape/箭头检查仍必须通过，不修改输入或基线。逐边记录替换/拒绝，并用原路由消融、独立碰撞/交叉评价与同节点图验收；若无法消除残留则继续检查通道内短路径与整体切线，不能仅凭数值筛查宣称视觉达标。排序/总预算不放宽，原42矩阵和测试证据保留。

E1-D7 单弧长边（in_progress）：D6加法器255条长边仅54条直线可达，201条确被节点遮挡，crossing保持639、碰撞0。继续固定布局，对受阻长边尝试固定少量、由dummy通道偏移导出的二次Bezier单弧；端点按弧线首尾切线裁切/定向箭头。控制凸包递归细分并用共享空间索引、精确shape谓词证明候选避障；固定细分/候选/工作预算，无法证明就保留旧安全路由并明确统计。单弧无内部反曲，但不声称完整dot spline；不提高交叉/碰撞且同节点图可读才保留。未处理的通用复杂长边仍需portal通道最短路径研究。

D7修订：D6全矩阵出现跳过dummy层序造成的严重交叉回退；`visible-all`保留失败消融且不设默认。D7直线/单弧须受每个中间row的原层序通道限制（相邻dummy分界不重叠、实际node避障仍单独证明），保留crossing实测gate，不据局部adder成功推广。

E1-D8 层中心次序约束（in_progress）：D7的恒x整行窄通道与整层斜向平移冲突，adder仅1条长直线+3条单弧通过，无法消除视觉缺陷，且新增1项共线拒绝。保留row-slab消融，增加rank-plane策略：只约束每层中心的原dummy次序，完整曲线/箭头避障继续由控制凸包证明承担；不声称交叉数自动不增，逐例实测。另定位共享源共线，采用通用同射线检测避免重叠，不按实例名修补。先adder同节点图，再完整42项；不放宽既有几何评价。

E1-D9 通道短路径（in_progress）：D8仍只有2条长直线+6条单弧，641交叉/0碰撞共线，视觉改善不足。停止继续堆单弧参数；依Graphviz实际“通道→短折线→受约束圆滑”机制，在原层序可用区间生成水平portals，以有界funnel/string-pull得到短折线，只圆滑真正必要的转角；直线段及圆角控制凸包完整shape校验，固定端点语义/原路由fallback。新策略独立保留D5/D6/D7/D8消融，验收先同节点图再完整矩阵/测试；不能以样条命令更少自动宣布等质。

### E1本轮收尾与下一入口（2026-11-29）

D6、D7、D8、D9实验当前状态均为completed，以上in_progress为各自开始记录；结论分别为交叉回退、视觉改善不足/共线失败、视觉改善不足、局部转角改善但全质量未通过。D9的42项完成、1792单测通过/1跳过、研究专项82通过及实际三列图已落盘；实验完成不表示用户的等质高性能目标完成。D9保持显式可选，不设默认。

下一项 **E2-COORD（planned）**：以固定Graphviz `position.c` / `common/ns.c`为主，先用phase3 oracle核对相邻分离约束、每边SLACKNODE/权重和虚拟边对齐，再实现独立辅助坐标求解。固定rank/order/输入测量，分别对比坐标前后和相同路由；验收同时看adder长边直线性/反复转向、交叉、避障、完整42项反例和耗时。不能通过仅加曲线参数、放宽评价或丢弃反例推进晋级。

## 2026-11-29 E2-COORD：源码级坐标求解与长边对齐

用户明确继续，并要求先让128位adder视觉达到dot水平，再比较性能，同时验证其它BLIF是否退化。本轮按此顺序，沿用project-lifecycle、netlist-schematic和linux-ssh-workspace；不把上一轮“研究实验完成”当作本轮目标完成。

| ID | 目标、依据与动作 | 验收/产物/风险 | 状态 |
| --- | --- | --- | --- |
| E2-S | 固定Graphviz16.1.0源码逐函数核查position/ns/长边权重及虚拟图；建立独立E2远端源码目录 | 原版本/失败/其它任务文件不覆盖；明确直接实现与尚未覆盖的功能 | completed（含postprocess前proper oracle） |
| E2-N | 实现紧树、cut value与pivot的network-simplex求解；实际辅助坐标约束/权重、LR balance、长边对齐 | 小图独立穷举oracle、整数可行性、确定性、预算/原异常；不用median/BK替代，不读参考坐标作为输入 | completed（原50M预算，adder最优） |
| E2-A | 先单独adder两view逐相位/同节点全图复核；必要时继续核对排序/虚拟边与端点路由差异 | 消除多余反复弯折；碰撞/共线0，交叉/线长/尺寸与dot相当；未达则继续定位，不提前谈加速 | Logic通过本轮视觉检查；Standard输出完成但评价不完整，未通过 |
| E2-R | 同固定EPFL及合成语料全42项回归，独立曲线/语义/排列/预算/日志和npm test | 逐例报告相对dot及E1的回退，保留失败；源码/质量约束不放宽 | completed（验证完成；4交叉退化+5评价不完整，拒绝全局晋级） |
| E2-P | 在视觉验收后固定配置比较性能，保留完整计时口径与测量限制 | 同轮重复、CPU隔离、完整成功/超时分母；未等质不宣称性能胜出 | completed（仅adder Logic；5次398.90/820.72ms，候选排除字体测量） |

大型构建/原始几何/日志在`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e2/`；第三方源码保持`/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`原样。主实现仍位于tools/research，只有完整等质证据后才讨论产品接入。ELK不决定AIG路线。

E2-R受控路由实验：首轮NS+visible-all复现了越过中间虚拟列而增加交叉的问题，小shared Logic由dot3变5。新增显式`visible-portal`消融，只允许穿过既有proper通道的长边直线，复用已验证的rank-plane/row-slab谓词；拒绝后保留原路径，不追加单弧搜索。先检查adder是否保持直线质量，再跑42项；不能以只避节点取代层序约束。原策略与失败输出保留。

E2-A末端复核：完整NS主体已近dot，首尾审查定位到真正被节点遮挡的残余长边；原逐层通道路由仍外绕过长。增加独立`visible-taut`实验：先用通道内可见直线，仅失败长边再尝试已有有界通道短路径/必要拐点圆滑。复用空间索引、原端点/箭头与预算失败恢复，不改其它策略、不按节点ID特判。复核所有hard/cross及首尾图，不以“只剩几条弯边”替代视觉验收。

E2-R预算修订：Standard adder独立诊断证明，排序已用31.04M，而NS即使零pivot的必要初始化/终验仍20.47M，两个30M子预算不能同时满足50M总额。NS先采用Kahn DAG快路径省去冗余SCC凝聚；dot-ns独享命名预算份额（排序搜索最多总额30%，routing预留20%），在完整可行树后按剩余额度减去线性终验/应用预留再启动NS搜索。所有hard上限不变，quota只返回已完整校验解，原全局hard失败继续抛出。其它坐标策略保持原样，需验证大图完成性和新几何，不能隐藏次优/退化。

E2-A排序差异续查：`full_ns_taut_final`是该固定配置的完整归档名，42项完成但未获全局晋级。首尾实图仍有一条明显外绕，独立审查说明源于局部order而非NS未最优。先以同全局预算对照transpose显式上限，再精读Graphviz等median的局部交换/扫层反向与保存best条件，必要时增加`dot-source`独立策略；旧dot行为/全部失败保留。不输入oracle层序、不按名称/坐标特判，不以局部截图掩盖末端差距。

E2-A整体样条续查：dot-source已使adder 257层/1786 proper顺序逐项匹配dot，原MSB外绕消失，主体达到同档组织质量。首尾实图仍显示5条LSB避障线带明显圆角折线风格。继续读固定`pathplan/route.c`与`common/routespl.c`的Proutespline整体拟合、barrier验证和确定性分割，实现独立`dot-spline`选项；输入为候选自己的通道短polyline，绝不使用参考路径。少量全局cubic候选须经现有实际shape/arrow/sourceRay/portal证明，固定route/global工作预算，失败保留原safe路径。原taut/visible/default保持；再验adder首尾、其它BLIF、完整tests和同轮性能。

E2本轮收尾：源码排序+NS+整体样条使adder Logic曲边5条、交叉642对dot643、转向反复0对1、线长+2.35%；主体/首尾/全部曲边实图已看，0.001精度独立复核hard0。最终42项输出完成、37项评价完整hard0，其余5项不算通过；完整单测1859通过/1跳过。最终配置/同轮5次计时/全部反例/图册见[E2报告](../experiments/aig_fast_layout_e2.md)。未切生产默认。

下一研究入口E3-CORRIDOR：完整矩阵证实新增样条在14个完整用例增加交叉；chain同源二边出现2个真实交点，均位于首个rank-plane之前。依Graphviz dotsplines端点扇出、rank间连续box通道与polygon/barrier机制补齐约束；单纯收紧单个rank平面或继续调控制点不足。固定此反例和adder已有视觉结果，保留visible-taut消融，先证明新路由不额外破坏边间次序，再跑42项；priority/Standard预算与虚拟合并问题另列，不用实例特判或宽预算隐藏失败。

## E3：完整布线通道、端点扇出与全EPFL验收

用户明确要求继续解决Standard128位adder及其它EPFL退化，先图形质量、后性能。沿用project-lifecycle与linux-ssh-workspace；保留全部E2快照，在`/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e3`独立运行。

| ID | 输入、假设与动作 | 验收、风险与产物 | 状态 |
| --- | --- | --- | --- |
| E3-S | 固定16.1.0 `dotsplines.c`端点box、相邻边/节点约束、rank box及polygon转换逐函数核对 | 实际源码机制与原创简化分开记录；保存chain反例、源/目标扇出测试与相位诊断 | in_progress |
| E3-C | 实现连续通道与端点扇出有序约束，短路径与整条样条共同受约束 | 不增加已定位同源边交叉；实际shape/arrow/端点安全不放宽；固定预算，独立排列/失败路径验证，保留E2消融 | implemented；全量视觉验收仍在推进 |
| E3-L | 处理Standard巨量虚拟节点及其它EPFL的排序/NS截断，逐相位对照Graphviz | 保持Standard逻辑层语义和全部节点；不得以提高原预算、读取参考坐标或实例特判替代算法修复；扩展诊断参考单列，不重写20秒超时 | planned |
| E3-V | Standard/Logic adder先实际图复核，再完整42矩阵与其它EPFL逐例图形验收 | 所有硬检查完整，明确参考缺失；回归相对dot和E2均报告；不能止于更快但质量退化 | 42项完整hard0；Standard视觉及部分线长/回退未通过 |
| E3-P | 最终质量固定后运行隔离配对性能、完整测试与产品冒烟，更新报告图册 | 计时从measured输入开始的限制保持；不将混跑单次时间当性能结果；未达质量不宣称替代 | planned |

E3-L分层受控扩展：native phase2证实priority/ctrl/router真实rank分别有776/98/320节点不同，且无parallel/virtual-chain合并；Standardadder的真实rank和80139dummy却完全相同。由此新增独立`logicRankPolicy=dot-ns`：原始DAG unit-weight/minlen1的network simplex，源nslimit1=2×真实节点，再按TB_balance平衡自由节点。保留latest-feasible消融，不改变Standard层约束；先验rank目标/原型规模、再验路由，避免用通道修饰掩盖分层模型错误。

E3当前检查点：已实现连续通道、统一中心扇出、真实Bézier端点裁切、共享shape BVH及有界回退；rank、source排序/坐标优化和最新42项已运行。39项原容量内完整hard0，但Standard视觉、reconvergent/cavlc退化与bar评价仍未收敛。E3-C/L/V均保持in_progress，E3-P仍未开始。详细逐例结果与限制见[E3报告](../experiments/aig_fast_layout_e3.md)。

质量优先的独立诊断：在原50M验收结果不变、原失败不覆盖的前提下，以显式400M及1B总工作容量、180秒硬上限分别检查Standard充分求解行为，区分模型缺陷与提前截断。此为诊断而非默认预算调整，不作性能胜出证据；第一档仍未完整收敛。离线质量检查可单独扩大检查容量，但判据、曲线精度和几何保持不变。

最新质量阶段：增加显式 `quality`（2B总工作/240M排序/1B坐标，原2N pivot不变），保留 `bounded` 50M。`full_quality_multitrim_v1` 42/42完整hard0，所有语义、排列、重复与输入不变性通过；对可完整评价的E2无交叉退化。Standard adder排序1507同native，但曲线转角仍约2.13倍、线长+12.6%，不能晋级。source-box、256段、取消corner reserve、aligned长直段等固定坐标消融均未全面解决，保持默认关闭/不采用；后续重点为完整box调整及实际路径/slack约束。当前单测1898通过/1跳过/0失败，E3-P仍未开始。完整结果以[E3报告](../experiments/aig_fast_layout_e3.md)顶部为准，以上早期检查点保留作历史。

端点视觉复核检查点：用户指出router 0顶面挤束和dec右来左入。源码确认dot默认自由中心端口与真实端点half-box，新增显式`dot-box`；修复真边界裁切、原通道子区间复证和一次冻结source-ray重检。`full_quality_dot_box_v1` 42/42完整hard0、节点不变及语义/排列/重复通过，npm test1917通过/1跳过。router/dec出入点已改善，但相对上一fan版本26项交叉增加，Standard adder1652→2333、bar Logic380689→514283，不能晋级。当前斜墙仍把dec末端handle压短；下一源码范围为`rank_box`矩形间隙与端点box联合区域证明，先相邻rank再长链，保留交叉和视觉回归。E3-V仍in_progress，E3-P未开始；图集与全部数字见报告顶部。

2026-11-29 用户随后明确“初步验收视觉效果，现在优化性能”。据此冻结上述dot-box视觉版本，暂停新的box/曲线模型调整，E3-V改为用户初步验收，E3-P进入执行：P1采样定位→保持遍历/tick/预算的存储与重复计算优化→42项完整几何哈希/语义/排列回归→串行旧新交替多次性能与内存对照。首轮热点Standard adder排序约20s、NS坐标约40s，布线约3.5s；这些旧单样本仅作定位，结果需同轮复测。失败、超时、几何不一致或原始异常均由性能任务边界记录Process Log，不能作为成功样本。

P1旧新优化验收：复用source排序缓存和DFS栈，将source NS树邻接改为有界连续数组，保持全部pivot/tick/搜索顺序。冻结输入42/42逐点几何及全部stats相同，反转原始数组仍相同、输入不变；252正式样本/84预热全部通过。Standard128位adder中位63.563→32.070秒，减少49.55%；全部42项中位合计减少38.30%，首轮41项变快。dec Standard首轮+5.75%，新Worker/三预热/五配对复测−2.04%，不覆盖首轮、不宣称稳定提速。npm test1931通过/1跳过，架构无违规，47 full-node mapped通过，三档产品benchmark routed/违规0。完整方法、范围和全部EPFL数据见[P1报告](../experiments/aig_fast_layout_p1.md)。峰值内存未独立测定；生产集成及端到端验收不属于此已完成的旧新对照。

P1最终状态completed（第一批几何保真优化）。生产Graphviz16.1.0 WASM的独立加法器对照也已完成：Standard候选33.629秒/dot65.021秒，Logic候选804.85ms/dot856.35ms；各3样本，全部匹配自身冻结几何。候选排除字体测量、dot包含render/JSON，不能宣称相同边界端到端或原生C版加速。原20秒超时保留，完整参考和180秒诊断单列；其余EPFL同轮dot性能、独立峰值内存和生产接入后续。

### P2：全部EPFL统一API边界性能对照

用户要求“其他EPFL也和dot跑完整性能对比，统一计时口径，保持已验收视觉不变”。本轮冻结P1全部48文件，不改布局、路由、生产和Simple。新增研究工具以已解析不可变model→完整curve-geometry为共同边界，18项各一预热、三对串行样本，整次API统一180秒deadline；初始化、克隆、验证及IO双方对称排除。

前置实测发现node-only测量17/18项与验收输入不一致，最大偏移5.08绘图单位，原因是pos五位有效数字与draw坐标精度不同；禁止回填冻结offset或静默改几何。为保真，候选每次重新执行原measurementDirectory对应的完整Graphviz采集，计入投影/render/parse/转换/createMeasuredDag及自研核心全部成本，并单列采集/核心时间；明确它是当前混合依赖流程，不能宣称完全独立后端。三个原Standard超时案例继续取原Logic测量来源，非按本轮速度选择；完整dot参考、原20秒失败均保留。

验证顺序已完成：实际来源和P1源码冻结核对→计时/测量漂移/原错误链/独占输出/worker整次超时测试→npm test→停止其它重任务→串行18项正式性能→每样本完整几何/全部stats/输入不可变与来源首尾复核→报告全部样本、失败分母及限制。状态completed（完整比较，不代表性能目标全面达成），原始结果留`aig_fast_layout_20261129_p2/dc_runs/p2_epfl_api_v1/`。

P2结果：18/18完成，108正式样本+36排除预热均保真，源与消费资产首尾不变。2项中位较快、16项较慢；Standard adder35.509/64.935s（候选/dot，−45.32%），priority Standard21.591/22.874s但区间重叠、首对候选更慢，不能作稳定胜出。bar Standard24.185/23.150s，全部Logic项均较慢。中位合计131.136/132.201s仅差0.81%，不能用大adder抵消多数慢项后宣称全面提速。20专项通过、npm test1951通过/1跳过、架构无违规；详见[P2报告](../experiments/aig_fast_layout_p2.md)。

### 2026-11-29 用户决定冻结

用户明确“算了先提交冻结吧，后续有需要再拉上来使用”。本 AIG 研究状态转为 frozen，不继续安排性能或视觉改动；保存本轮源码、测试、语料和证据，保留产品 Graphviz。标记 `aig-layout-research-freeze-20261129`，后续恢复位置、已知测量依赖、性能限制和原始远端资产见[冻结记录](aig_fast_layout_freeze.md)。本状态覆盖上文研究历史的待办，不表示通用高性能目标已完成。

## 2026-12-12 大图协作独立验证

依[任务书](large_scale_shell_collaboration_and_1m_benchmark_plan_2026_12.md)第 6、7 节执行。基线为 e9315415，独立工作树已对齐同期开跑的 Yosys QA 至 89099262。任务书记录的是实施前的状态。独立验证后，代码通过 `a82efed6` 合入，S4 仍未通过验收。详见[实测与未通过项](../progress/large_shell_1m_2026_12.md)。

| 工作包 | 依赖、动作与通过条件 | 风险 | 状态 |
| --- | --- | --- | --- |
| S0 LS-01、02 | 登记两份真实语料和离线代理。原版 10K、Yosys 基线已归档 | 不同机器与设计不合并计算加速比 | 已执行 |
| S1 LS-03 至 05 | 上下文、原子导航、取消、延迟意图与事件。三端协议 63/63 | 旧版本误提交、跨页串用 | 专项通过 |
| S2 LS-06、07 | 能力协商、骨架与缓存、直接追踪、分页与忙态。保留 v1.0 行为 | 过期结果覆盖和预算超限 | 专项通过 |
| S3 LS-08 | 按 S1 协议验证 Tcl/Python 异步回执、选区缓存和同步兼容 | 重定向、错误回执与死锁 | 专项通过 |
| S4 LS-09、10 | 四组浏览器场景和真实语料回放已接入独立命令，按原阈值检查日志和性能 | Linux 延迟超限，真实索引只支持局部标量连接 | 验收未通过 |
