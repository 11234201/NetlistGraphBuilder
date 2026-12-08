# 降低后续维护 token 消耗：第二轮修改计划

日期：2026-12-08（Asia/Shanghai）。基线提交：`b84d6cd`。观察期间工作树有用户进行中的改动（parser/netlist/domains 源码与测试，期间也出现过 `docs/ARCHITECTURE.md`、`docs/DEBUGGING.md`），本计划未触碰它们。
状态：**T0–T2 已实施并通过本批验收**。D1 选 A，D4 默认排除 mapped 网表。其余批次暂缓。

## 1. 与第一轮的关系

[第一轮上下文成本计划](context_efficiency_plan.md) 已完成 P0–P3：建立 [排障与阅读路由](../DEBUGGING.md)、人工源码/测试映射和只读 `tools/context_query.mjs`，入口必读文档预算下降约 48%；P4（接口收窄）未做，整体 token 收益仍“待验证”。

第一轮只优化了“读哪些规则”。本轮针对第一轮没有覆盖、但实测占比更大的三类消耗：

1. **命令输出**：一次 `npm test` 的输出约 25 万字符，绝大部分是通过用例。
2. **搜索噪声**：生成数据、vendor、研究资产和 mapped 网表让普通关键字搜索返回百万级字符。
3. **文档存量**：现行契约、历史阶段计划和研究报告混放；单份大文档迫使整份读取。

本轮不改变第一轮的边界：运行时、数据流、冻结范围（Simple、AIG 研究）、验证强度和日志要求全部保持。

## 2. 只读观察（2026-12-08 实测）

计量口径：PowerShell 字符数（UTF-16 单元），不是 token 实测；按约 4 字符/token 粗估仅供排序。

### 2.1 命令输出

| 观察 | 数据 | 影响 |
| --- | --- | --- |
| `node tools/run-unit-tests.mjs` 默认 spec reporter | 2,513 项（2,495 pass / 6 fail / 12 skip），2,662 行、249,075 字符，耗时 51 秒 | 一次全量单测约 6 万 token；其中失败汇总段仅 10,083 字符（4%） |
| 失败信息重复 | 每个失败在行内和末尾 `failing tests:` 各出现一次 | 失败越多，重复越多 |
| `tools/test-mapped-cases.mjs` | 每用例一行，失败才输出 JSON 和 stderr 尾部 2,000 字符 | 已较精简，作为其它工具的参照 |
| `node --test-reporter=dot` | 已验证对 runner 有效：通过只输出 `.`，失败输出完整堆栈，但无计数汇总 | 零代码即可降到约 1 万字符级，但缺少 pass/fail 计数 |

> 当前工作树的 6 个失败（`operator_symbol_primitives`、selection outline、`workbench_input_stream` 等）来自用户进行中的改动，不属于本计划范围，仅作为输出量样本。

### 2.2 搜索噪声

`git grep -n` 全仓与“排除噪声路径后”的返回字符数：

| 关键字 | 全仓 | 排除后 | 主要噪声来源 |
| --- | --- | --- | --- |
| `NAND2` | 1,503,415 | 3,673 | `src/infer/builtin_cell_catalog_data.js` 单行、mapped 网表 |
| `direction` | 5,737,557 | 132,749 | 同上，加研究 JSON |
| `createWorkbenchSearchScope` | 2,303 | 2,303 | 无（专有符号不受影响） |

主要噪声文件：

| 路径 | 规模 | 说明 |
| --- | --- | --- |
| `src/infer/builtin_cell_catalog_data.js` | 1.2 MB，第 3 行 **1,255,880 字符** | `tools/inventory_cell_libraries.mjs` 生成的 `JSON.parse("...")`；任何命中都返回整行 |
| `docs/research/assets/` | 179 文件，29 MB | 冻结的 AIG 研究 PNG/JSON/SVG；单个 JSON 最大约 1.2 MB |
| `tests/fixtures/mapped/` | 48 文件，5.9 MB | 综合后网表；cell 名、pin 名命中成千上万行 |
| `tests/fixtures/elk_parity/oracles/` | 13 文件，3.7 MB | 单个 oracle JSON 2.5 MB |
| `vendor/`、`native/vendor/`、`tools/vendor/` | 约 4 MB | elk.bundled.js 1.5 MB、viz.js 1.1 MB、json.hpp 0.9 MB |
| `tools/research/` | 157 文件，约 1 MB | 冻结研究工具 |

仓库没有任何供搜索工具使用的忽略文件（`.ignore`、`.rgignore` 均不存在）；`.gitignore` 已覆盖 `dc_runs/`、`mytest/`、`dist/`、`%SystemDrive%/`。

### 2.3 文档存量

| 观察 | 数据 |
| --- | --- |
| 跟踪的 Markdown | 164 份，约 2.7 MB |
| `docs/` 根目录 | 34 份 Markdown + 1 份 pptx；现行契约（ARCHITECTURE、DESIGN_SPEC、DEBUGGING、SKILLS_AND_RULES、USER_GUIDE、PLAN）与历史材料（STAGE_0–8、`code_review_2026_11_*`、`architecture_review_*`、`eq012_*`、`routing_*`、`project_issue_list_*`）混放 |
| `docs/plans/` | 43 份，多份 30–66 KB；状态只能打开读，`PLAN.md` 第 5 节只覆盖部分计划 |
| `docs/ARCHITECTURE.md` | 约 65 KB / 380 行；`src/layout/` 12 KB、`src/app/` 8 KB、AIG 8 KB + Show Path 6 KB、Liberty 5 KB，其余章节 0.5–3 KB |
| `docs/STAGE_8_PLAN.md` | 84 KB，“进行中”阶段，已完成与未完成内容混在一起 |
| `docs/progress/work-log.md` | 188 KB，59 节，日期 2026-11-12 至 11-29，已停止追加 |
| `README.md` | 52 KB；“近期核心功能演进”5.3 KB 与 CHANGELOG 重复，“项目目录结构”3 KB 与 ARCHITECTURE 部分重复 |
| 历史文档入链 | STAGE 计划 15 个文件引用；`eq012_*`/`routing_*` 主要互相引用；`work-log.md` 5 个；`architecture_review_*`、`usage_sharing_outline` 0 个 |

### 2.4 环境

- Windows PowerShell 5.1 的 `Get-Content` 默认按系统 ANSI 代码页读取，无 BOM 的 UTF-8 中文文档（仓库全部 `.md`）会变成乱码；代理通常需要再读一遍。`.gitattributes` 已固定 UTF-8/LF，不应为此加 BOM。
- 本机未安装 `rg`；不同代理的搜索工具对 `.ignore` 的支持不同，T0 需逐一确认。

## 3. 目标与边界

目标：在不降低约束和验证强度的前提下，减少以下三项的返回字符数，并用第 9 节的方法对照：

1. 标准验证命令的终端输出；
2. 常见关键字搜索的返回量；
3. 典型任务需要整读的文档量。

明确不做：

- 不修改运行时行为、布局/路由/解析算法、provider 默认值、mapped 用例集合和任何测试断言。
- 不删除任何文件、失败证据或历史资产；“归档”只是移动路径并修正链接，且需单独授权。
- 不修改 `tools/research/`、`docs/research/` 内容和 [AIG 研究冻结](aig_fast_layout_freeze.md)、[Simple 冻结](simple_layout_freeze_baseline.md) 覆盖的任何文件；忽略文件只影响搜索，不影响 git 和测试。
- 不通过压缩换行、删约束或超长行换取“文档变短”。
- 不改全局个人技能和代理托管配置；只改仓库内文件。

## 4. 批次总览

| 批次 | 内容 | 依赖 | 风险 | 预期收益 | 授权 |
| --- | --- | --- | --- | --- | --- |
| T0 | 计量基线与工具兼容确认 | 无 | 无 | 为后续对照 | 随 T1 |
| T1 | 搜索降噪：`.ignore` + AGENTS 搜索/编码约定 | T0 | 低 | 搜索返回降 1–3 个数量级 | 需授权 |
| T2 | 测试输出精简：brief reporter 与脚本 | T0 | 低 | 每次全量单测约 −95% 输出 | 需授权，含决策 D1 |
| T3 | cell catalog 生成格式改为多行 | T1 | 中 | 绕过 `.ignore` 时也不会整行爆量 | 可选 |
| T4 | 文档索引与历史归档 | 无 | 中（链接） | 目录浏览和计划判断成本下降 | 需授权，含 D2/D3 |
| T5 | ARCHITECTURE 与 STAGE_8 按章节拆分 | T4；用户当前对 ARCHITECTURE/DEBUGGING 的改动已提交 | 中（锚点） | 按路由读 1–12 KB 而非 65 KB | 需授权 |
| T6 | 扩展 DEBUGGING 路由覆盖 | T5 | 低 | 高频领域减少盲搜 | 需授权 |
| T7 | 超大测试文件按场景拆分 | 无 | 中 | 改单个用例时少读 | 仅随功能改动顺带，不单独启动 |
| T8 | 复测与结论 | T1–T6 中已实施者 | 无 | 判断是否继续 | — |

建议顺序：T0 → T1 → T2（同一批交付，最快见效）→ T4 → T5 → T6；T3、T7 视情况。

## 5. 各批次详细设计

### T0 计量基线与工具兼容确认

1. 固定计量脚本，放在被忽略的 `dc_runs/token_cost_2026_12/`，不入库。脚本记录：
   - 全量单测终端输出字符数（默认 reporter 与候选 reporter）；
   - 第 9 节固定关键字集合的 `git grep -n` 返回字符数（全仓 / 应用忽略规则后）；
   - 第 9 节固定任务的必读文档字符数（沿用第一轮的 LF 规范化 UTF-16 口径）。
2. 确认各代理搜索工具对忽略文件的支持（Antigravity 内置搜索、Codex/Claude Code 使用的 ripgrep 等）。ripgrep 原生支持 `.ignore` 与 `.rgignore`；若某工具不支持，T1 的 AGENTS 约定作为兜底。
3. 只把小结果表追加到本计划第 10 节；完整输出留在 `dc_runs/`。

完成条件：基线数值齐全；工具兼容表明确，未确认项标“未知”。

### T1 搜索降噪

**新增 `.ignore`（仓库根）**，初稿：

```gitignore
# Search-only exclusions for agents and ripgrep/fd. Git, tests and release are unaffected.
# Override with `rg --no-ignore-dot` (or `-uu`) when a task really needs these files.

# Generated data with megabyte-long lines.
src/infer/builtin_cell_catalog_data.js

# Third-party bundles.
vendor/
native/vendor/
tools/vendor/

# Frozen research evidence and assets (read via their freeze records).
docs/research/assets/
tools/research/

# Large recorded oracles and synthesized netlists.
tests/fixtures/elk_parity/oracles/
tests/fixtures/mapped/**/*.v
```

取舍说明：

- `docs/research/*.md` 和 `docs/research/cell_library_inventory_sources.json` 不忽略：前者是可读报告，后者被单测读取。
- `tests/fixtures/mapped/**/*.v` 被忽略后，需要查 fixture 内容时应显式指定路径（如 `rg PATTERN tests/fixtures/mapped/sop/sop_015_mapped.v`，显式路径不受 `.ignore` 影响）。若 D4 选择保留 mapped 可搜，删除此行，接受较多 cell 名命中。
- `.ignore` 不影响 `git grep`、`tools/context_query.mjs`、`npm test`、架构检查和 Windows release。

**修改 `AGENTS.md`**（只在 “Change hygiene” 末尾增加约 4 行，不改其它约束）：

- 搜索默认遵守 `.ignore`；需要搜索生成数据、vendor、冻结研究或 mapped 网表时显式给出路径。
- 不支持 `.ignore` 的工具，搜索时排除同一组路径。
- 在 Windows PowerShell 5.1 读取文本用 `Get-Content -Encoding UTF8`（或代理自带的文件读取工具）；不要为此给文件加 BOM。
- 长输出命令优先使用精简模式（T2 落地后补上具体命令）。

**验证**：重跑 T0 的搜索计量；`npm run test:docs`（AGENTS 无相对链接改动时仍跑一次）；确认 `git status` 只多出 `.ignore` 与 `AGENTS.md`。

**回滚**：删除 `.ignore`，还原 AGENTS 新增行。

### T2 测试输出精简

**新增 `tools/test-reporters/brief.mjs`**：Node 内置 test runner 的自定义 reporter（异步生成器，消费 `test:pass`、`test:fail`、`test:diagnostic` 等事件）。输出：

1. 每个失败一次：测试文件（相对路径）、完整测试名、错误类型与消息、断言 `actual/expected` 摘要（单字段截断到约 2,000 字符并注明截断）、首个仓库内堆栈帧；不在末尾重复；
2. 末尾一行汇总：`tests / pass / fail / skipped / todo / duration_ms`，与 spec reporter 计数一致；
3. 可选：耗时最长的 5 个测试文件（便于发现慢测），默认关闭，`BRIEF_SLOWEST=5` 开启。

**新增 `package.json` 脚本**：

```json
"test:brief": "node --test-reporter=./tools/test-reporters/brief.mjs tools/run-unit-tests.mjs"
```

- `tools/run-unit-tests.mjs` 不改：测试发现集合和执行顺序不变。
- 退出码沿用 runner：有失败即非零。

**需决策 D1**（二选一）：

- **方案 A（推荐）**：`npm test` 保持 spec，新增 `test:brief`；AGENTS 写明“代理用 `npm run test:brief`，覆盖范围与 `npm test` 相同”。改动最小，人和 CI 习惯不变。
- 方案 B：`npm test` 改为 brief，新增 `test:verbose` 保留 spec。代理零学习成本，但会改变人工使用习惯和已有文档中的输出描述。

**日志与失败路径**（满足 [SKILLS_AND_RULES 第 7 节](../SKILLS_AND_RULES.md#7-错误日志开发与验收要求) 对开发工具的要求）：

- reporter 自身异常不得吞掉测试失败：捕获后输出 `operation=test.report`、`code=test.reporter-failed` 及原始异常 stack，并保持进程非零退出；
- 新增 `tests/unit/test_brief_reporter.test.js`：喂入构造的事件流，验证通过/失败/跳过计数、失败只出现一次、截断标记、文件路径相对化、reporter 内部异常时原测试失败仍可见。

**其它长输出命令**（只审计，不在本批修改）：逐个运行 `test:architecture`、`test:docs`、`benchmark`、主要 e2e 脚本并记录输出字符数，超过约 2 万字符的列入后续候选，统一原则为“终端摘要 + 完整日志写入 `dc_runs/` 并打印路径”。

**验证**：同一工作树下 spec 与 brief 的 tests/pass/fail/skip 完全一致；`npm test` 全量通过（排除用户进行中的失败，见 2.1 说明）；`npm run test:architecture`；输出字符数写入第 10 节。

### T3 cell catalog 生成格式（可选）

目标：即使有人绕过 `.ignore`，命中一个 cell 也只返回一行。

- 修改生成器 `tools/inventory_cell_libraries.mjs` 的输出格式：保留 `JSON.parse(...)`（大对象 JSON.parse 通常比对象字面量解析更快，不应改为字面量），改为每个 cell 一行的 JSON 文本，例如 `String.raw` 模板字符串，每行一个 `"CELL":{...}` 条目；生成器断言内容中不含反引号与 `${`。
- 不重新解析原始库、不改变任何 cell 事实：生成前后 `builtinCellCatalog` 做 `deepStrictEqual`；核对 provenance 中哈希字段的计算对象（文件字节还是对象），若是文件字节需同步说明。
- 验证：`builtin_cell_kinds`、`cell_library_inventory` 单测；`npm test`；`npm run test:mapped-cases`（推断入口受影响）；浏览器加载耗时与 `npm run benchmark` 对照；`npm run release:windows` 冒烟（发布包含该文件）。
- 若加载耗时变差超过噪声范围，放弃 T3，仅依赖 `.ignore`。

### T4 文档索引与历史归档

**T4a 计划索引（低风险，先做）**：新增 `docs/plans/README.md`，每份计划一行：文件、主题、状态（进行中/已完成/冻结/暂缓/历史）、最后更新日期、一句话范围。`PLAN.md` 第 5 节保留需求表，计划状态改为链接本索引，不复制。

**T4b 历史归档（需决策 D2）**：新建 `docs/archive/`，移动以下已结束或纯历史文件（初稿，授权时逐项确认）：

| 类别 | 文件 |
| --- | --- |
| 已完成阶段计划 | `STAGE_0_PLAN.md` … `STAGE_7_PLAN.md`（STAGE_8 进行中，见 T5） |
| 一次性评审 | `architecture_review_2026_11_07.md`、`code_review_2026_11_07_extended.md`、`code_review_2026_11_08_algorithms.md` |
| eq012/路由暂停期材料 | `eq012_focused_*`（3 份）、`routing_pause_snapshot_and_code_audit.md`、`routing_plan_conformance_audit.md`、`routing_restart_checklist.md`、`routing_restart_handoff.md` |
| 其它历史 | `project_issue_list_2026_11_25.md`、`architecture_evolution.md`、`usage_sharing_outline.md`、`progress/work-log.md` |

步骤：

1. 用 `git mv` 移动（保留历史），新增 `docs/archive/README.md` 说明“归档内容只作追溯，不是现行契约”。
2. 写一次性脚本（放 `dc_runs/`，不入库）重写全仓 Markdown 中指向被移动文件的相对链接；README、CHANGELOG、`native/README.md` 等由 `check_docs_links.mjs` 扫描的文件一并处理。
3. 如有代码或测试通过路径读取这些文件，先 `git grep` 确认；发现即从归档清单移除。
4. `npm run test:docs` 必须 missing=0；`node tools/context_query.mjs` 的映射校验仍通过。

**T4c README 去重（需决策 D3）**：删除“近期核心功能演进”，改为一行链接 CHANGELOG；“项目目录结构”只保留顶层目录一句话说明并链接 ARCHITECTURE。保留用户面的安装、运行、教程内容。

### T5 大文档按章节拆分

前置：用户当前对 `docs/ARCHITECTURE.md`、`docs/DEBUGGING.md` 的改动已提交，避免冲突。

**ARCHITECTURE**：

- `docs/ARCHITECTURE.md` 保留为约 8 KB 的总览：分层原则、静态依赖门禁、数据模型核心不变量、错误处理原则、产品范围决策和子文档目录。
- 新增 `docs/architecture/`，按现有章节原文迁移（只移动，不改写语义）：`parser.md`、`netlist.md`、`infer.md`、`layout.md`、`render.md`、`timing.md`、`ui.md`、`app.md`、`process_log.md`、`liberty.md`、`aig.md`（含 Show Path 与结构分析）、`remote_and_launcher.md`。
- 原锚点兼容：总览中保留同名标题加一行链接，使 `ARCHITECTURE.md#分层原则` 等已有入链继续有效；`check_docs_links.mjs` 不校验锚点，需在一次性脚本中额外检查所有 `ARCHITECTURE.md#...` 入链的标题仍存在。
- 同步更新 DEBUGGING 路由表、SKILLS_AND_RULES 第 6 节、SKILL “必读上下文”，改为直接指向子文件。

**STAGE_8_PLAN**：拆为 `STAGE_8_PLAN.md`（目标、未完成项、现行验收标准）与 `archive/STAGE_8_history.md`（已完成项的过程与验证记录）。迁移时逐条核对，不丢失任何未完成项或验收条件。

验证：`npm run test:docs`；锚点检查脚本；用 T0 的固定任务复测必读文档字符数。

### T6 扩展排障路由

在 DEBUGGING 的“按责任边界阅读”和 `context-routes` 表中为高频领域补充已核对的入口（每条：症状、源码文件、符号、聚焦测试、日志 operation/code）：

| 候选路由 | 起点（实施时逐一核对） |
| --- | --- |
| layout-routing | `src/layout/anchor_layered/`、`src/layout/spatialIndex.js`、正交路由/校验边界 |
| parser-ir | `src/parser/verilogParser.js`、`src/netlist/graph.js`、`src/netlist/connection_resolver.js` |
| infer-cells | `src/infer/builtin_cells.js`、`src/infer/operator_profiles.js` |
| timing | `src/timing/timingParser.js`、`timing_matches.js`、`timing_scopes.js` |
| multibit | `src/domains/netlist/netlist_bus_projection.js`、`src/netlist/signal_interval_index.js` |
| aig-show-path | `src/domains/netlist/show_path.js`、`src/ui/show_path_controller.js` |

约束沿用第一轮：映射是人工核对的起点，不是完整调用图；文档总长以约 200 行为上限，超出先查重复。`tests/unit/context_query.test.js` 中对映射表格式的检查必须继续通过。

### T7 超大测试文件（不单独启动）

`quick-input-controller.test.js`（53 KB）、`graph-render.test.js`（49 KB）、`timing-stage6.test.js`（49 KB）、`aig_fast_layout.test.js`（47 KB，冻结范围，**不拆**）、`workbench-lifecycle.test.js`（41 KB）等。仅在功能改动需要修改其中用例时，按场景拆为多个顶层 `*.test.js`（runner 只发现 `tests/unit/` 顶层文件），拆分前后测试名集合与数量一致。

### T8 复测与结论

用第 9 节方法复测，结果写入第 10 节。结论按“各指标变化 + 局限”写，不把字符数下降直接表述为 token 或费用下降；若 T1+T2 已覆盖主要消耗，可以结束本轮，不为完成表格启动 T5–T7。

## 6. 文件级修改范围

| 批次 | 新增 | 修改 | 移动 | 不碰 |
| --- | --- | --- | --- | --- |
| T0 | `dc_runs/token_cost_2026_12/*`（忽略） | 本计划第 10 节 | — | 其它全部 |
| T1 | `.ignore` | `AGENTS.md`（约 4 行） | — | 被忽略文件本身 |
| T2 | `tools/test-reporters/brief.mjs`、`tests/unit/test_brief_reporter.test.js` | `package.json`；`AGENTS.md`（补命令）；方案 B 时还有 README“测试与验证” | — | `tools/run-unit-tests.mjs`、任何既有测试 |
| T3 | — | `tools/inventory_cell_libraries.mjs`、`src/infer/builtin_cell_catalog_data.js`（重新生成） | — | cell 事实、原始库 |
| T4 | `docs/plans/README.md`、`docs/archive/README.md` | 入链所在 Markdown、`PLAN.md`、`README.md` | 4b 清单内文件 | `docs/research/`、冻结记录 |
| T5 | `docs/architecture/*.md`、`docs/archive/STAGE_8_history.md` | `ARCHITECTURE.md`、`STAGE_8_PLAN.md`、`DEBUGGING.md`、`SKILLS_AND_RULES.md`、SKILL | — | 源码 |
| T6 | — | `DEBUGGING.md` | — | `tools/context_query.mjs` 语义 |

所有批次：编辑前后检查 `git status`，只暂存本批显式路径；不暂存 `dc_runs/` 与用户的进行中改动。

## 7. 风险与应对

| 风险 | 应对 |
| --- | --- |
| `.ignore` 让代理“找不到”真实存在的引用，误判为无影响 | AGENTS 明确被忽略的类别与显式路径用法；`context_query`、`git grep` 不受影响；架构检查仍覆盖全部 `src/` |
| brief reporter 计数或失败信息与 spec 不一致 | 单测对照 + 同一工作树双 reporter 计数一致才能合入；spec 始终保留 |
| 归档后断链或锚点失效 | `test:docs` missing=0 + 一次性锚点检查；总览保留同名标题 |
| 拆分 ARCHITECTURE 时改动语义 | 只做原文迁移；diff 审查时按章节比对，移动与改写不混在同一提交 |
| 与用户进行中的文档改动冲突 | T5 前置条件：相关文件无未提交改动 |
| catalog 格式变化影响加载性能或发布包 | T3 带性能对照和 release 冒烟，变差即放弃 |

## 8. 待用户决定

| 编号 | 问题 | 推荐 |
| --- | --- | --- |
| D1 | `npm test` 保持 spec 并新增 `test:brief`，还是默认改为 brief | 保持 spec + 新增 `test:brief` |
| D2 | 是否授权移动历史文档到 `docs/archive/`（第一轮明确未搬迁） | 授权，先做 T4a 索引再做 T4b |
| D3 | README 是否删除与 CHANGELOG 重复的“近期核心功能演进” | 删除，改为链接 |
| D4 | mapped 网表是否从默认搜索中排除 | 排除，需要时显式路径搜索 |
| D5 | 是否实施 T3 | 先只用 `.ignore`，T3 作为可选 |

## 9. 计量方法

沿用第一轮的字符数口径（LF 规范化、UTF-16 单元），三组固定测量：

1. **命令输出**：同一工作树分别执行 spec 与 brief 的全量单测，记录字符数、行数、计数一致性。
2. **搜索返回**：固定关键字集合 `NAND2`、`direction`、`createWorkbenchSearchScope`、`AnchorLayered`、`details.error`、`ObjectRef`；分别记录全仓与应用忽略规则后的 `git grep -n` 返回字符数（`.ignore` 的路径集合通过 pathspec 排除模拟）。
3. **必读文档**：固定 4 个任务（layout 路由缺陷、parser 新语法、Compare 搜索缺陷、日志字段缺失），按当时 DEBUGGING 路由计算需整读的文档字符数。

可选：在真实修复任务中记录代理会话的实际 token（如工具可提供），作为参考，不作为严格对照。

## 10. 记录

| 日期 | 批次 | 结果摘要 |
| --- | --- | --- |
| 2026-12-08 | 计划 | 只读观察见第 2 节；未修改任何源码、测试、配置或其它文档 |
| 2026-12-08 | T0 | 在 `mfs-remote` 根据已提交的 `77401472c956b6e723613193619caebdf6127d39` 建立隔离快照，索引树哈希 `058b7c8561fbdfb2b6751f758346be2ee95c528b` 校验一致。Node v24.16.0、npm 12.0.2；验收沿用同一目录，只叠加本批变更。 |
| 2026-12-08 | T1 | 根目录加入 8 条搜索排除规则，mapped 仅排除 `*.v`。Codex Windows 自带 rg 15.2.0，已核对默认、显式文件路径和 `--no-ignore-dot` 的行为；mapped README、研究报告与来源清单仍可默认搜索。远端无 rg，使用下表的 Git pathspec 计量；Antigravity、Claude Code、fd 未验证。 |
| 2026-12-08 | T2 | `npm test` 保持原 runner 和 spec 输出，新增 `npm run test:brief`。4 项聚焦测试及两种 reporter 的全量对照通过，架构和文档检查通过。 |

计量脚本和完整日志保存在
`mfs-remote:/home/wzh/my_code/netlistGraphBuilder/token_cost_2026_12_77401472/snapshot/dc_runs/token_cost_2026_12/`。
快照的来源、环境、命令与退出码分别记录在本节、`environment.txt`、`*.command` 和 `*.exit`。

### T0–T1 搜索返回量

在固定索引上用 `git grep --cached --no-color -n -F` 计量，过滤列使用从 `.ignore` 规则换算的排除 pathspec。基线模拟与规则落地后的复测数值一致。字符按 UTF-8 解码、统一 LF 后统计 UTF-16 单元。

| 关键字 | 全仓字符（行） | 应用规则后字符（行） |
| --- | ---: | ---: |
| `NAND2` | 1,500,063（3,461） | 4,613（35） |
| `direction` | 5,741,170（1,490） | 147,326（1,114） |
| `createWorkbenchSearchScope` | 2,289（14） | 2,289（14） |
| `AnchorLayered` | 30,607（169） | 30,363（167） |
| `details.error` | 38,050（309） | 37,480（304） |
| `ObjectRef` | 38,821（305） | 38,821（305） |

### T0–T2 必读文档基线

沿用完整文件计量，每题内按路径去重。四题共用 AGENTS、DEBUGGING、ARCHITECTURE 和日志规则所在文件。布局另计原理图 Skill、DESIGN_SPEC 和 AnchorLayered README，parser 另计原理图 Skill，Compare 另计原理图 Skill 和 DESIGN_SPEC，日志另计日志使用指南。首批新增的 AGENTS 约定为各题增加 496 字符，文档拆分暂缓。

| 任务 | 文件数 | 基线字符 | 验收字符 |
| --- | ---: | ---: | ---: |
| 布局路由缺陷 | 7 | 75,145 | 75,641 |
| Parser 新语法 | 5 | 61,264 | 61,760 |
| Compare 搜索错误侧 | 6 | 72,441 | 72,937 |
| 日志字段缺失 | 5 | 65,364 | 65,860 |
| 四题合集 | 8 | 86,012 | 86,508 |

### T0–T2 单测终端输出

| 快照与命令 | 字符 | 行数 | 总计 / 通过 / 失败 / 跳过 / todo / 取消 | 退出码 |
| --- | ---: | ---: | --- | ---: |
| 基线 `node --test-reporter=spec tools/run-unit-tests.mjs` | 249,556 | 2,618 | 2,601 / 2,600 / 0 / 1 / 0 / 0 | 0 |
| 基线 `node --test-reporter=dot tools/run-unit-tests.mjs` | 2,842 | 132 | 无计数汇总 | 0 |
| 验收 `npm test` | 250,072 | 2,624 | 2,605 / 2,604 / 0 / 1 / 0 / 0 | 0 |
| 验收 `npm run test:brief` | 349 | 4 | 2,605 / 2,604 / 0 / 1 / 0 / 0 | 0 |

验收时两种脚本的计数和退出码一致，新增的 4 项测试全部通过。成功运行样本的终端返回量下降 99.86%。这是字符统计，尚未实测会话 token 用量或费用。

### T2 输出审计

首轮全量运行发现 Node 直接执行入口模块时，汇总事件带有入口文件路径。brief 原先只接受没有文件路径的事件，虽无测试失败，仍以 `test.reporter-failed` 非零退出。已改用事件流的最终汇总，并加上实际文件入口的回归覆盖。初次输出保留在 `acceptance-brief-first-pass.log`。

| 命令 | 字符 | 退出码 | 说明 |
| --- | ---: | ---: | --- |
| `npm run test:architecture` | 194 | 0 | 459 个模块、1,181 条依赖；无未解析依赖、层级越界或环 |
| `npm run test:docs` | 203 | 0 | 相对文件链接无缺失 |
| `npm run test:launcher` | 159 | 0 | Node 与 Python 启动器 |
| `npm run test:workbench` | 693 | 0 | Linux headless Chrome |
| `npm run test:process-log` | 1,955 | 1 | 同一提交的原样快照和叠加变更后均复现。E2E 预期 `netlist.parsed-with-warnings`，实际为 `netlist.parsed`，见脚本第 119 行 |
| `npm run benchmark` | 1,650 | 0 | 默认 provider 报告 `native-layered`，使用全节点 |

以上审计样本均低于 20,000 字符。浏览器日志失败保留在 `baseline-process-log.log`、`process-log.log` 和 `process-log-repeat.log`。
