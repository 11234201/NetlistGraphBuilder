# NGB 内部仓联合交接验证记录 · 2026-12-15

使用[统一说明](../design/internal_ngb_handoff.md)交给内部 AI。交接材料的 Git 来源为 `b028a3ff`。本次只修改开发文档和验证工具。原有 C++ 插件、Tcl API、布局器与运行时保持原样。

## 范围和重建

- 联合包 `dc_runs/ngb_cpp_tcl_handoff_20261215.zip` 含 873 个文件。两次独立构建得到相同的 SHA-256 `f91b0a692ccd2419bdd2c1c80d8f7a5de4d8a6f4a9c05df427eee8b5b19ddb75`。在已创建 `dc_runs/` 的完整仓从固定提交执行 `git archive --format=tar b028a3ff | python3 -B tools/build_ngb_handoff.py dc_runs/rebuilt.zip`。使用同版生成器和压缩库。目标文件已存在时停止。
- 解压后先看 `START_HERE.md`，填写 `AI_TASK.txt` 中的两个路径。联合任务要求在内部仓核实真实命令和锁。C++ 只读 Provider 没有任意命令执行通道。测试中由 Yosys 内嵌 Tcl 识别两个公开样本对象，内部实现需按 [T0–T7](../plans/internal_ngb_tcl_ai_implementation.md) 做通用对象解析和授权。
- 环境为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/ngb_combined_20261215_1kkNZ01E`，Linux x86_64，GCC 11.4、CMake 4.2、Python 3.10.12、Node 24.16、Tcl 8.6.12、Yosys 0.53、Chrome 146。以下日志相对于该目录的 `dc_runs/`。单包入口为 `python3 -B tools/verify_ngb_handoff.py`。归档、日志与私有临时材料均不入 Git。

## 两轮检视、修复和复测

| 节点 | 第一轮 | 第二轮 |
| --- | --- | --- |
| 联调与原测试修复 `e0385bf0` | `qa1.log` 暴露旧 SVG 属性假设。改为匹配实际端子与 Inspector 输出方向。原始时序、草稿、报告、离线 SVG 校验保留 | 补实时 SVG 同一输出引脚标红。真实 timing 的 `timing_agent2/3` 两轮各 4 阶段通过 |
| 选区与版本 | 用真实 `select -list` 读回结果。检出 `host1/2/3` 的 Compare 取样竞态，关闭诊断面板可能引发另一帧绘制 | 同一浏览器任务内检查完成状态并采集双侧几何。新增关日志后与原相机比对。等真实 SSE 就绪，拒绝错误页面、侧别、根、路径、空引用和伪造 ID。两轮 `joint1.log`、`joint2.log` 通过 |
| 教程与 AI 计划 `21de1254` | 从 Markdown 提取脚本，验证文件模式和 DemoHost。首次 QA 自动点击定位在可视区域以外 | 明确清空选区、点击居中目标和回执顺序。`lab2.log`、`lab3.log` 三种练习全通过。文档链接和标题复核两轮通过 |
| 构建和验收 `b028a3ff` | 固定 Git 来源、包内散列、测试项数与浏览器回执。发现环境变量可能只跑 caption 子集 | 清除缩减场景的环境开关，拒绝重复统计、跳过和缺失用例。两轮各 4 项工具负测通过，缺 SDK 与篡改脚本在构建前失败。两次全仓单测均 4392 通过、0 失败，Darwin 专项在 Linux 跳过 1 项，架构检查通过 |

## 小图点击与双向回读

补充探针运行在完整参考树，独立于包内的常规联调。采用真实 Yosys Python owner、原生 Linux 启动器和独立 Tcl。探针调用 [QA 脚本](../../examples/yosys_adapter/qa_scenario/run_qa_commands.tcl)推进至 `proc` 的 revision 3，复用[在线 Tcl 驱动](../../tests/e2e/yosys_online_shell.tcl)和[原生选择审计](../../tests/e2e/yosys_online_owner.py)。在 Node 单调时钟上从点击前量至收到 Tcl 通知，再按同一 ticket 核对原生选择。实际源身份、工作台拉取、缓存和宿主读回一致。单次点击到 Tcl 门槛为 200 ms。

| 样本 | 第一轮到 Tcl / 宿主（ms） | 第二轮到 Tcl / 宿主（ms） |
| --- | ---: | ---: |
| `u_core` 内寄存器 | 89.61 / 97.13 | 90.66 / 98.01 |
| `u_core/u_alu_lo` 内加法器 | 91.18 / 97.60 | 90.77 / 98.83 |
| 总线抽头 | 130.04 / 140.61 | 116.86 / 125.19 |
| 独立转义标量网 | 99.54 / 102.18 | 95.80 / 102.54 |

- 首次探针假定顶层必有显式路径、把 Tcl 列表与显示路径混用，并按别名查找不存在的抽头。按真实 `providerScope` 和原生位号修正。两轮记录为 `measure5–8.log`、`raw1.log`、`raw2.log`。画布命中 `swapped[7:4]`，Yosys 原始位号与 `lo_y[3:0]` 均为 30、31、32、33。宿主选整条线，另核对请求位段 7 到 4。无独立几何的标量别名用 `edge_cases.v` 的真实标量 `\sig[3:0]` 验证。
- 三启动器另测点击至 SSE。Node 两轮 89.32 / 90.79 ms、Python 88.11 / 88.79 ms、Native 86.39 / 86.33 ms。认证、128 条事件重放、断连清理、悬停无选区事件和日志导出检查通过，Tcl/Python 大图客户端 11/11。详见 `events1.log` 和 `events2.log`。

## 交接包独立验收

正式包由 `deliverA` 和 `deliverB` 各自从头生成、解压、校验、构建和运行。两次退出码均为 0，19 步均通过。输出在各自 `ngb_handoff/dc_runs/handoff-check-*/result.json`。日志为 `verifyA.log` 和 `verifyB.log`。包内没有 SDK、浏览器、已编译的二进制、设计凭据和测试运行日志。

| 每轮检查 | A | B |
| --- | ---: | ---: |
| 原生启动器、C++ 插件构建的 CTest | 10/10、6/6 | 10/10、6/6 |
| Node 专项 | 247/247 | 247/247 |
| Tcl 事件、独立 owner 生命周期 | 4/4、9/9 | 4/4、9/9 |
| 文件 Shell、真实 C++ 同宿主、插件浏览器 | 3/3 | 3/3 |
| Yosys 源身份、历史多页、全五条工作流、真实样本与在线大图 | 13/13 | 13/13 |
| 在线大图三次点击到 Tcl 最大值 | 91.314 ms | 91.642 ms |
| 同一批点击到对应 Yosys 回执最大值 | 150.571 ms | 158.042 ms |

内嵌 Tcl 验收通过原生 `select -list` 确认第一版 `u_left`、过期事件拒绝后仍选中 `u_small`，刷新再点击得到第二版 `u_repeat`。Python owner 对照的大图从 hierarchy 到 abc_clean，实际 3,407 个原始单元和 3,547 个 Whole 节点，画布点击经 SSE 到达 Tcl 后，按每次 ticket 读回正确对象。两轮均完成版本 6→7 的异步优化、旧图与手势重叠、刷新、比较、历史拒绝、结束清理。另有完整树的 `qaLarge1`、`precheck` 及预览包 `preview1` 的独立在线轮次。

上述结果仅代表公开样例及其原验收断言。未接触内部仓，未对私有 DB、私有 STA 或内部性能签收。本次没有修改产品代码、发布输入或验收阈值。未重跑产品 47+282 综合矩阵和 C++ 对 Python 十轮性能测试，原门槛已保留在计划中。

## 完整仓追加的忙态性能验收仍未通过

以下测试独立于包内的 19 步。使用完整参考树的原生启动器和相同 Yosys 环境，运行 `npm run test:large-shell-yosys` 与 `npm run test:large-shell`。GPU 轮将 `NGB_CHROME` 和 `NGB_CHROME_BINARY` 指向转发原参数、添加 `--enable-gpu --use-angle=vulkan` 的 Chrome 启动脚本。最后一轮在包验收结束后先跑 Yosys，再跑模拟宿主。各项帧间隔 P95 均要求 **小于 20 ms**。

| 环境 | 模拟 10K 交互（ms） | 模拟忙态（ms） | 真实 Yosys 忙态（ms） |
| --- | ---: | ---: | ---: |
| 默认无头 Chrome | 32.0 | 17.9 | 36.4 |
| RTX 3090 第一轮 | 18.8 | 17.7 | 34.6 |
| RTX 3090 第二轮 | 18.9 | 22.7 | 34.4 |
| RTX 3090 单独串行复测 | 18.4 | 19.6 | 30.8 |

四次真实 Yosys 的忙态场景都刷新到版本 7，均未达到[帧间隔要求](../../tests/e2e/large_provider_concurrent_pass_e2e.mjs)。最后一轮模拟宿主退出码为 0，Yosys 为 1。保留 `shellSolo.log` 和 `large_shell/*/report.json`。两轮功能通过和一次模拟宿主达标均不能代替真实忙态签收。后续须在相同场景定位帧延迟并复测，保留原阈值。
