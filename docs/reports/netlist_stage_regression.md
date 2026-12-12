# 47 个设计的三阶段回归验收

日期：2026-12-08；服务器复验跨至 2026-12-09。扩展既有回归，不改变运行时输入契约。原始 RTL 的来源说明见
[mapped fixtures](../../tests/fixtures/mapped/README.md)。

## 范围与验收

- 同一批 47 个 case ID 各导出 `proc`、`coarse`、`mapped`，共 141 个阶段输入。
  `proc` 已转换过程块；`coarse` 保留 techmap 前的字级单元；`mapped` 完成 Nangate 映射。
- 导出结构 Verilog 和同阶段 Yosys JSON。固定工具、RTL、库和产物的 SHA-256，禁止覆盖旧运行。
- Parser/连接解析器逐位对照独立 JSON，包括声明宽度、方向、signed、实例参数、pin 位序、
  常量、切片、拼接与 alias。图的物理端点及 Bus/Bits 连接事实必须一致。
- 中间阶段使用固定的 Yosys 0.53 内部单元接口配置，不从被测 JSON 临时推断方向，
  不以黑盒全通过代替算子覆盖。最终阶段配对实际 Liberty。
- 所有阶段执行 Whole 全图、Bus/Bits 严格布局和 SVG 生成，默认 provider 跟随
  `DEFAULT_LAYOUT_PROVIDER_ID`，保留显式覆盖。不得 fallback 掩盖失败。
- 保留 checked-in 47 个 mapped fixtures 与现有多 bit 专项测试；生成的网表、JSON、日志、
  报告留在服务器 `dc_runs/`，仓库保存稳定生成器和门禁。

## 失败边界

生成器按 case/stage 记录非零退出、超时和原始异常，保留失败尝试。
runner 在拥有进程生命周期的边界记录有界 Process Log（operation/code、case/stage/mode/provider、
原始 error/stack/cause），导出同一 JSONL。缺失/重复身份、hash 不符、子进程失败、超时、
无效 JSON、错误 provider、未完成布线及几何违规均失败；不允许部分矩阵声称全量通过。
本任务不改变浏览器操作流程，日志详情及 JSONL 在 CLI 边界验证。

## 常规验证入口（2026-12-12接入）

`npm run test:mapped-cases` 现在串行执行原47项严格mapped与本矩阵的完整282项，不再需要每次对话单独补命令。`npm run test:release` 同样要求完整矩阵证据，缺少stage项的旧验收报告不再有效。数据按[一次配置说明](../release_acceptance.md#三阶段数据一次配置)注册后，可在后续隔离检出直接复用；没有数据、只跑子集或改变原45秒时限不能签收。下面保留原生成命令和历史实测。

## 结果

远端工作目录：`mfs-remote:/home/wzh/my_code/netlistGraphBuilder/netlist_stages_20261208`。
使用服务器已有 RTL、Yosys 0.53 和 Nangate45 库，无需新增运行时依赖：

```sh
python3 tools/synthesize_netlist_stages.py \
  --yosys /home/wzh/software/yosys_install/yosys \
  --rtl-root /home/wzh/my_code/netlistGraphBuilder/liberty_synthesis_20261110/dc_runs/local_resyn_ut_yellow_cases_v6/yellow \
  --library /home/wzh/open_source/ngb_liberty_synthesis_20261110/nangate45.lib \
  --output dc_runs/generated --jobs 2
npm run test:netlist-stages -- --manifest=dc_runs/generated/manifest.json --report=dc_runs/evidence/matrix-final.json
MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-hard
npm run test:multibit-fixtures
npm run test:multibit-browser
npm run test:brief
npm run test:architecture
npm run test:docs
npm run benchmark
```

生成已完成 141/141，0 失败。首轮增强语义检查发现 11 个阶段输入在 Bits 细节预算耗尽后
丢失拼接输入连线；失败记录保留于 `semantics_20261208/semantics_all2.json` 和
本工作目录 `dc_runs/evidence/matrix1.*`。修复位于共享连接解析边界：耗尽 bit 细节预算时，
拼接、复制、切片和常量保留有界源片段，最多 4096 段；重复数量不控制工作量。
源 IR、原始完整连接事实和预算诊断保持可追溯。紧凑常量保留真实序列，与转义线网名称隔离。
新增负例拒绝同网负载冒充驱动、错误的算子显示位宽，以及常量/转义名冲突。

全量单测首轮使用的早期工作区快照有 5 个 history 测试因 mount DOM stub 缺少
`classList.toggle` 失败；当前工作区已有对应夹具修复，更新快照后的聚焦 42 项全部通过。
保留 `dc_runs/evidence/unit.log`，不改写首轮证据。

最终快照基于 `63d0bd68564b0a9bc259b2cd797292553fa78132` 加本任务工作区改动。
远端 `dc_runs/evidence/final-code.sha256` 固定两个运行时文件和两个校验入口的指纹；
生成的 manifest SHA-256 为 `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`。
Yosys 二进制及 Liberty 的指纹、每个 RTL/Verilog/JSON 的指纹均在 manifest 内。

| 最终门禁 | 结果 | 远端 `dc_runs/evidence/` 下的证据 |
| --- | --- | --- |
| 47 × 3 × Bus/Bits，严格布局与语义 | 141 份输入，282/282 通过，硬违规 0；各阶段 94/94 | `matrix-final.json`、`matrix-final.log` |
| 全量单测 | 2635 通过，1 个既有跳过，0 失败 | `unit-final.log` |
| architecture / docs | 459 模块，1181 边，无缺失/跨层/循环；文档无失效链接 | `architecture-final.log`、`docs-final.log` |
| 确定性 / layout fixtures | 5/5 | `layout-final.log` |
| 既有严格 mapped | 47/47，硬违规 0 | `original-mapped-final.log` |
| 原多 bit fixtures | 40/40，48 次模块/profile 检查 | `multibit-fixtures-final.log` |
| 原多 bit 浏览器专项 | 10 个脚本全部通过（含 Log 详情与 JSONL） | `multibit-browser-final.log` |
| 标准 benchmark | 1024/4096/8192 三档均 routed，硬违规 0 | `benchmark-final.log` |

以上最终命令退出码全部为 0。完整矩阵 provider 为 `native-layered`，每个组合上限 45 秒，
全图且禁用 provider fallback。最终失败 JSONL 为空；故障注入单测另外验证失败日志的
operation/code、case/stage/mode、原始 stack/cause、作用域隔离及 JSONL 一次性导出。
普通产品路径的失败/恢复和 JSONL 继续由原多 bit 浏览器专项验证。

基准默认 provider 为 `native-layered`，每档重复 3 次；本轮与其他验证并行，
不把时间差归因于性能改善。三档布局中位数分别为 310.4 / 1454.7 / 4060.8 ms。

Windows 专用检查在本机执行（服务器无法运行 Windows 命名管道/启动器）：
`npm run release:windows -- -SkipTests -PackageSuffix three-stage-regression-20261208`。
普通沙箱首轮阻止命名管道与日志目录访问；授权执行后打包和离线 HTTP/Worker 资源烟测通过。
复用上述服务器全量单测。产物为 ignored `dist/NetlistGraphBuilder-v1.8.0-win-x64-three-stage-regression-20261208.zip`，
SHA-256 `3049e6dba0713e2a4fb07ca123657f3a002a9739df78f81f164327e36c6bc0ae`。
包内运行时文件与服务器指纹相同，`ELKJS-LICENSE.md` 与 vendored 许可证指纹相同。

## 提交前复核（2026-12-09）

- 紧凑回退限定到实例引脚。alias 两侧段数相同、宽度不同仍按原有位置语义处理，显示层保留未证明的边界。
- Bus 投影按源片段位宽与重复次数计算引脚宽度。区间查询覆盖整个紧凑显示槽时才给出精确命中，单 bit 查询保留范围边界。
- 复验目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/netlist_stages_review_20261209`。
  复用原生成 manifest 和输入，候选代码指纹在 `dc_runs/evidence/review-code.sha256`。
  `dc_runs/evidence/matrix-review.json` 记录 282/282 通过，硬违规 0。
  单测 2636 通过，1 个既有跳过。原严格 mapped 47/47、多 bit fixtures 40/40、
  多 bit 浏览器、架构、文档、布局确定性及基准均通过，日志在同一证据目录。
- Windows 离线包与启动烟测通过，产物为 ignored
  `dist/NetlistGraphBuilder-v1.8.0-win-x64-three-stage-reviewed-20261209.zip`，
  SHA-256 `9cd8315a97cb22d8689ee057b845c6776057230e7e8bae869dd08325f012f71f`。

## 嵌套复制与工作区语义复核（2026-12-09）

嵌套复制实例引脚的区间事实现保留内层信号、外层偏移和每层重复步长。遍历受共享步数、
段数、深度和记录数预算约束，预算用尽返回有界诊断。

三阶段门禁增加对实际工作区的检查。显示投影必须覆盖原物理连接，Split/Join 分支与主干的
逻辑边及位宽必须一致，布局后的连接身份和显示位宽必须与布局前相符。
真实 provider 输出的删边和位宽篡改均有拒绝用例。固定上游配置未包含的中间单元类型会使门禁失败。

复验使用独立目录 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/netlist_stage_followup_20261209`，
基线为 `e1f94e4e8bb05e27efefef4644766ca5e9fcd863` 加本轮修正。
`dc_runs/evidence/followup-code.sha256` 记录最终代码指纹，完整布局矩阵保存在 `matrix-final.*`。
此前 `matrix-followup.log` 的未完成运行因校验器收尾更新而主动停止，保留作过程记录。

Windows 离线包及启动烟测通过。产物为 ignored
`dist/NetlistGraphBuilder-v1.8.0-win-x64-three-stage-followup-20261209.zip`，
SHA-256 `5eccfc57e607413ba808388a95cd28cfa17dc0316a15477987e186ef2fb5a355`。

| 本轮门禁 | 结果 | `dc_runs/evidence/` 证据 |
| --- | --- | --- |
| 最终三阶段布局及工作区语义 | 141 份输入，282/282 通过，各阶段 94/94，硬违规 0 | `matrix-final.json`、`matrix-final.log` |
| 全量单测 | 2642 通过，1 个既有跳过，0 失败 | `unit-final.log` |
| 原严格 mapped | 47/47，硬违规 0 | `mapped-followup.log` |
| 原多 bit fixtures | 40/40，48 次模块/profile 检查 | `multibit-followup.log` |
| 原多 bit 浏览器 | 10 个脚本全部通过，含 Log/JSONL | `browser-followup.log` |
| 架构 / 文档 / 基准 | 全部通过，三档基准均 routed、硬违规 0 | `architecture-followup.log`、`docs-followup.log`、`benchmark-followup.log` |

## 共享验收机上的 mapped 超时排查（2026-12-13）

上轮 `89099262` 的严格 mapped 有 7 个用例在布局阶段超时，分别为
`dp_003`、`dp_018` 至 `dp_020`、`sop_004`、`sop_014` 和 `sop_015`。
三阶段矩阵在 30 分钟时中止，已通过 208 项，超时 9 项，余下 65 项没有结果。

对照指向共享主机负载为主因。复测时 `mfs-remote` 有 96 个逻辑 CPU，一分钟负载约为 93–101。
保留原检出 `2ae59310`、Node 24.16.0、同一 manifest 和默认 provider，
单独运行原三阶段 worker 的 `dp_020 / mapped / bus`。12 月 12 日该项用时 23.247 秒，
本次到 45 秒仍未完成。同机 12 月 8 日的严格 mapped 原版 `dp_003` 布局也从
9.662 秒变为 61.837 秒。仅凭这些数据无法区分超线程、缓存和内存带宽各自的影响。

CPU 采样发现 AnchorLayered 重复构建字符串索引、排序和复制依赖。优化保留完整层序扫描、
四向 BK 候选、反馈弧决策和逐阶段校验。以 `17a68dc5` 为基线，在独立诊断脚本中
逐条计算输出节点（含端口）、边和布线树的 SHA-256。下表两组的三项摘要前后均一致，
硬违规为零。时间仅统计布局，单次测量受负载波动影响。

| 严格 mapped 全图 | 基线 | 优化后 | 节点 / 边 / 布线树 |
| --- | ---: | ---: | --- |
| `dp_003` | 53.190 s | 41.992 s | 1134 / 2998 / 1387 |
| `dp_020` | 88.914 s | 69.984 s | 3792 / 11408 / 5129 |

其中 `dp_020` 优化后的诊断进程限制在同一 CPU 插槽的 6 个逻辑 CPU 上。
另在 Windows、Node 24.12.0 下无绑核复测该单例，完整进程耗时从 13.826 秒降到 10.902 秒。
远端排查记录在项目下的 `mapped_perf_17a68dc5/dc_runs/perf/` 与
`mapped_perf_original_17a68dc5/dc_runs/perf/`。
这些诊断数据仅用于归因。正式结果以[标准发布验收](../release_acceptance.md)同一提交的完整报告为准，
仍要求 47/47、282/282、每项 45 秒、每组 30 分钟、全图、无回退和零硬违规。
