# ELK-inspired Simple layout and routing work log

## 2026-12-15 运行限制与参数调整计划

- 12-16 07:52 常规收尾。rc1 的 7bec7a1b 干净检出通过 test:release 全部 23 组，单测 4625 通过、1 项平台跳过，完整 47+282 通过。独立 test:mapped-cases、benchmark:frontend 均于 00:53 前通过。45 对区间树实验在 64、256 组无超出波动的首选改善，保留现值。恢复查看结果后又完成 rc1 四组浏览器和同一提交的 Windows 带后缀验收包，ELK 许可一致，10 个 Worker、652 个本地请求、无外部请求。报告、文件摘要及阶段提交见[执行报告](../reports/runtime_limits_execution_2026_12.md)。仅在本地提交，不推送。

- 12-16 00:18 按用户要求停止百万门专项。核对了 CHANGELOG 已知限制和此前复测结论，停止并确认原版慢例、候选、固定配对和诊断队列均不活动，剔除模拟百万门交互。保留先前已提交的代码和记录。常规产品验收转用并行界面任务合入后的最新提交 7bec7a1b，取单提交副本 rc1，独立运行发布套件、前端、区间树和常规 mapped。此前 rc0 的两次启动因调整队列和候选版本主动终止，不作通过证据。

- 12-15 23:16 LIM-07、08a、08b、08c/d、09 本地提交 94803c93、37a7aa1f、a2e04e5e、bb70b536、e62b276c。与基准产品代码的候选差异由 t4/…/changed.sha256 记录。将 e62b276c 制成单提交离线副本供远端验收，rc0 确认真实 HEAD、干净检出、脚本可执行和 2888 项链接通过。没有推送。执行队列按 t1 原版、t4 候选、reference/t4 五对同版和五对交错、rc0 完整发布门禁、交互和失败图时间线串行进行。性能配对在候选 matrix 及比较成立后才进行。文档与结果后续单独提交。

- 12-15 23:14 07b 复查。t5、t6 两版逐图、探针与无探针指纹一致。固定 64 按预期收益排序将实际失效边总数降到 889，只有 mapped 目录模块移动两个 Join，隐藏标签增加 1，唯一线长增加 74661.44，4 抽头以上入选从 61 降至 42，保持原序。t7 组合全套 4606 通过、1 跳过，架构、链接、总线身份、部分输出和 Worker 复验通过。

- 12-15 23:12 用户明确要求通过检视后逐阶段本地提交且不推送。已提交 LIM-00 至 06 的计划、工具、修复和专项测试，分别为 da52decd、e067b3da、e3e555e0、8762efad、92b89c36、c5e65d99、217c97d7。另一项任务自行提交的检查器变化已经排除。t7 在并行界面版本 9986b8b0 上组合，46 项聚焦及预算浏览器复验通过。LIM-02 的 flat_mapped 于 1689.728 秒 V8 晋升分配失败，峰值 22517508 KiB、65532 映射。原配额保留，等待其余图。正式 Linux 验收改用本地候选提交的离线副本，停止仍在排队且尚未执行任何检查的单独 Yosys 任务，统一运行全套发布验收。

- 12-15 23:06 LIM-07a 在 4 个模块、三个阶段共 2746 个候选上实测三档。32/64/128 分别选入 58/109/184 个，实际失效边使 12/11/10 批直接退回，剩余 3 批仍未成功，探针前后 36 次最终指纹和质量匹配。未发现局部搜索为主因，07c 不启动。t6 全套通过 4591、跳过 1，架构、2849 条链接及 13 项 Join 专项通过。固定性能另排 5 对同版、5 对换序，不用首轮单点声称提速。

- 12-15 23:01 t3 的 8192 单元配对诊断表明测量结束保留堆分别降低 3.94/3.95 MiB，但普通进程峰值换序后反向，暂不采用 08a。Windows 测试包验证通过，SHA-256 1195c7e6…，许可原件比对通过。首轮 Join 六批和固定 64 排序实验独立记录，跟踪产物与撤回方法见[执行报告](../reports/runtime_limits_execution_2026_12.md)。

- 12-15 22:58 LIM-08b 实际接入的节点、段独立插入与逐项查回均为 16777217/16777217，前缀复用成功，峰值 3127272/3122292 KiB。08b 不能覆盖 P4/P5 单表或证明整图通过。LIM-07a 实测 proc 的 bp_be_csr_05 按 64 选取后须重布 90 条边，整批回退。启动 07b 固定 64 排序实验。LIM-03 第二次检查修复快照替换、远端分页遗漏、紧凑子范围误判，并加强 01 对失败事件和 10 对固定样本重放。t3 全套 4585 通过、1 跳过、0 失败，六项浏览器、架构和链接通过。t4 最新聚焦 10/10，重放实际 1480 条和 5 次超时。t4 的候选脚本已按 t1 完成后再执行的顺序排队。Windows 需要本机私有 Python、PowerShell 和 Windows 进程冒烟，准备在忽略目录 dc_runs/limits_windows_4be62805 中用 4be62805 的 git archive 加已核对 t4 哈希的运行时代码制作带后缀的本地验证包。Linux 已执行全套单测，Windows 传 -SkipTests，不签发发布验收。

- 12-15 22:50 LIM-02 首轮 proc/coarse/mapped 493/493/494，BHT proc、coarse 及三份 15×128 为 case-timeout，固定 1449 项全有。LIM-05b 三档只在构造例恢复超额明细，保留 100000。LIM-06 的 20 项测量成功，dp_020 解析三档原始边 25159/31884/41433、位警告 116/86/50，独立投影三档抽头 7064/7065/7065。eq_004 解析改变原始边，投影未增加抽头。保持 4096。LIM-10 t3 单测首轮 4573 通过、1 跳过、1 失败，普通网名检查意外触发区间读取。第一版修复、旧投影无记录、部分查询双驱动保留、长路径日志、08a 工具等 76/76。复查又发现可复制的快捷标记过期，改为检查当前快照已经物化的证据并增加替换反例。

- 12-15 22:39 阶段复查。`base` 旧版 strict 47/47、完整 282/282、benchmark 三档通过，`t1` 原版诊断 495×3 及 282 项，位预算警告 30/31/20 与 52，未观测建图区间超额。`t2` 首轮 724/728，失效的投影插桩定位导致四败。更新定位后 732/732。端点 449 条与 S5 原序、排序后分别 byte-equal，排序后 SHA-256 8dd9b744…。两项旧浏览器验证通过。新预算浏览器首轮重复赋值门槛误用 3，实测需求 7+1 后修正，只在浏览器改策略，Single/Compare 与 Bits 三例复验通过。静态检视修复 Timing 按名回退、Provider 快照提示、直接边、紧凑 assign 和外部 Join 计数保留。`t2/dc_runs/limits/LIM-03/` 两种原生节点及段键均止于 16777216，分页实验完成 16777217 次查回及前缀复用。启动独立验证层分页候选，暂不据此宣布整图验收。LIM-09 检视发现两个子进程读取混用字节/码元，按已有码元政策修复。

- 12-15 22:30 LIM-02 诊断已覆盖 proc、coarse 分别 495 项。触发位展开警告的样本分别 30 和 31，区间溢出均为 0，最高 BHT proc 99502 条。依据反例启动 LIM-05、06 的隔离实验准备，先保留原阈值。LIM-07 初选多 Join 的 bp_be_csr_05 和 bp_cce_05，保留目录结构不同的 bp_cce_dir_sets 与 bp_cce_msg_cached 为独立验证。LIM-08b 依据既有 nodeIds.append 真实溢出做离线容量实验，其他 08 项等待本轮长测。发现工作区其他任务有 docs/PLAN.md 和连续列表计划，远端验证只同步 LIM 文件。

- 12-15 22:27 LIM-01 初版 36/36，复查补充生成的子进程异常退出、过期回包、取消、同批写盘失败清理、宿主映射与结果身份校验。最新 `t1/checks.log` 81/81，含真实小图复跑、Join、预算工具和旧策略替代测试，25 个独立输入配置预检成功。原始 strict 47/47 零违规。`t1/run_limits.sh` 已经 bash -n 验证，用户级临时单元 `ngb-lim-soxl-baseline`（150 GB，禁交换）等待原始门禁及诊断结束后自动执行三个四分片批次、四图串行、十八项历史独测和超时诊断。实际日志 `t1/dc_runs/limits/LIM-02/`。LIM-04 开始清理无效字段。LIM-09 开始按表审查显示、传输和服务边界，只补已证实缺口。

- 12-15 22:23 LIM-02 初测。`t1` 复用原版产品，`node tools/connection_budget_audit.mjs --synthetic` 复现第 100001 条记录清空、按名与按位无结果及 wiring 二次超额未进入汇总，4097 需求出现遗漏，七项存 synthetic.log。`--stages … --only dp_001 --workspace` 已跑真实工作区，sop_004 的 Join 三档初测存 join0.log。基于这些可重复反例，启动 LIM-03 的完整性修复和 LIM-04 行为测试准备，与尚未完成的其他基线保持隔离，不调参。

- 12-15 22:20 LIM-00 复核。mfs-remote 项目根下新建 `limits_4be62805_SOXLWecL/base`，用 git archive 取 4be62805。SHA-256 按内容校验专项 11/11 文件，历史三阶段成功交集 483 个，摘要 f515dbe8…，环境和固定名单在 `base/dc_runs/limits/LIM-00/`。LIM-02 先跑原始 mapped 门禁与无修改 benchmark，其他批次待工具完成复核后逐一启动，防止测量相互干扰。

- 22:18 启动 LIM-00、01。基于主干 4be62805，工作区已有三份规划文件。核对 67 项、生效路径与远端输入，保留原始配额，补单调时钟和独立校验。按专题计划第 3 节拒绝漂移与伪成功。远端访问正常，Node v24.16.0，96 核，内存可用约 218 GiB，注意共享负载与对照串行。

- 22:01 LIM-P 开始。初查 `git status --short --branch` 干净，HEAD 为 `4be62805cef8`。对照 67 组清单、主干近两轮总线改动、百万门复测与发布门槛，计划输出逐项处置与可复核的实验顺序。验证覆盖、引用和工作区范围。仅规划，防止把旧实验数值直接套到当前版本。
- 22:04 对照 `git diff --stat 9beaa356 HEAD`、连接与投影、Join、百万门工具和回归入口。当前 Whole 和专项的图准备有差异，需分列。SSH 只读检查 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/` 下的清单与历史记录。逐文件计算 SHA-256，专项输入 11/11 匹配。按三阶段成功定义取交集，483 项名单摘要与第二轮记录一致。核对了 282 项矩阵清单本身，未重跑各配置。
- 22:10 [专题计划](../plans/runtime_limits_and_calibration_2026_12.md)已覆盖时限、完整性、路由、单表容量和交互。逐行核对 `limits.csv` 的编号、对象与原值，67/67 对应，另列 Auto 案例。核对远端身份样例与复核脚本路径。复审后补充清除外部运行参数和统一配对差计算方式。
- 22:12 LIM-P 完成。检查 Markdown 表格、测试路径、UTF-8 和相对链接，在远端用 `sh -n` 核对命令语法。仅新增专题计划、更新执行登记和本日志。未改产品和测试，未重跑基准。后续从 LIM-00 核对生效范围开始，当前版本的预算损失、运行时和四图覆盖仍待实测。

## 2026-12-15 总线信号身份与属性继承实施

S1 至 S4 依次修正右端对齐与无关属性失败、声明与端点范围、检查面板与复制、跨视图和只读查询。提交为 `c84f3441`、`6be28b37`、`c80c335c`、`973b0cb7`。S5 对照了 449 个多位端点、实际接线位置、浏览器剪贴板、SVG 导出、会话与旧 Golden。未改动布局引擎、编辑权限或源模型。[集成复核记录](../plans/bus_signal_identity_and_attributes_refactor_2026_12.md#7-集成复核记录)保留性能代价、已知边界及复现位置。

按[分阶段记录](../plans/bus_signal_identity_and_attributes_refactor_2026_12.md)执行。S0 在 `mfs-remote` 的 `/home/wzh/my_code/netlistGraphBuilder/bus_inspection_20261215_xjbE7a8h/refactor` 复验 5 项单测、6 份浏览器输入的 24 个实际鼠标选区，文档相对链接检查通过。超短共享段中心可能命中相邻分支，使用命中测试核对所属线段。阶段日志保留在 `dc_runs/`。

## 2026-12-15 总线信号身份与属性继承调研

- 基线为 `82bd98a4`。从加法器输出只接低半段、再经 Split 接入 Join 的样例出发，分别核对逻辑区间、显示选区和 Inspector。范围见[执行安排](../plans/execution-plan.md)。
- 在 Linux 复核 5 组浏览器样例、Yosys 截断对照和 141 份输入的 Buses 投影。补入异宽别名导致无关网注释失败、复制内部 ID、搜索与远程读取边界。原版单测 4,441 项通过、1 项跳过。语料清点不计作布局门禁。
- 从[调研报告](../research/bus_signal_identity_and_attributes_2026_12.md)提取脚本复跑，141 行输出与首轮逐字节一致。8 条缺范围 Split 有完整引用，60 条缺范围 Join 为拼接。DC 对照据版本手册，未运行商业版 GUI。初探误选示例的记录已排除。
- [重构计划](../plans/bus_signal_identity_and_attributes_refactor_2026_12.md)从 S0 固化样例开始，先修位序和属性隔离。报告与计划加入后，`npm run test:brief` 再次通过 4,441 项，失败 0 项，跳过 1 项。`npm run test:docs` 未发现缺失的相对链接。本次只改文档，运行时重构与正式合成回归留在实施阶段。

## 2026-12-15 NGB 联合交接

- [统一入口](../design/internal_ngb_handoff.md)结合 C++ P0–P8 与 Tcl T0–T7。交接包以 `b028a3ff` 为准，包含可执行的双向测试和完整 AI 提示词。两次独立构建得到相同 ZIP，分别从解压目录通过全部 19 步。
- [验证记录](internal_ngb_handoff_2026_12.md)区分包内检查、完整仓追加测试与未签收的内部项目。包含真实宿主原生读回、四类点击、失败注入、三启动器复验及大图帧间隔实测。

## 2026-12-15 内部 NGB 插件教程和 AI 交接

- [开发教程](../design/internal_ngb_plugin_tutorial.md)提供可编译的独立小宿主、真实 RPC 校验和浏览器刷新步骤。[内部 AI 实施计划](../plans/internal_ngb_plugin_ai_implementation.md)从真实宿主勘查开始，按 P0–P8 记录证据、失败与回退。同步修订调试入口、Yosys 计划和 C++ 示例说明。
- 两轮独立解压复验均通过 CTest 6/6、Node 专项 247/247。Chrome 能打开第一版并刷新到第二版，探针核对发布失败、第三版发布后的旧版本淘汰。全仓 `npm run test:brief` 4392 通过、1 跳过、0 失败，架构检查和文档链接检查通过。内部 DB、真实 STA 和内部性能仍需在内网验收。
- 交接包 `dc_runs/ngb_plugin_handoff_20261215.zip` 仅作本次交付，不入 Git。最终 SHA-256 为 `4c35db9dcb23bae688c9b150e48dc0886c6d98ea858a924eec6d3a78799dee33`。构建与验证日志在 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/ngb_internal_guide_20261215_ZnfwfSED/dc_runs/`。

## 2026-12-11 — EDA 平台后续阶段启动

- 核对三份计划及源码：Phase 0–3 已合入，Phase 4/5 待实施。按用户要求创建 `codex/eda-platform-phase4-5`；按 WP 提交，每包两轮检视修复。
- WP-13 分成前端 canonical ViewSession 选区提交、Node/Python SSE、C++/Tcl 三条协作实现；WP-14 纯契约并行。五语言启动器仍保持控制面与数据面边界。
- `mfs-remote` 可用，Node v24.16.0 / Python 3.10.12 / tclsh 已存在；当前目录为多个历史任务的父目录，新验证使用独立子目录，不覆盖已有资产。未检测到系统 `yosys`，后续可选适配验证需另行核对可用工具位置。
- WP-13 完成两轮独立检视修复：wire 字段、模块/会话过期、发送顺序、订阅通知窗口竞态、Python 原子快照、Tcl callback 隔离和诊断脱敏。最终三宿主浏览器点击至事件为 141/138/136ms；host 3/3、remote protocol 60/60、native 4/4、Tcl 4/4；Log 详情及 JSONL 实际验证通过。
- 远端最终全单测 3170 通过/1 跳过/0 失败（含并行 WP-14 27 项）；架构零违规/环、文档 missing=0。完整日志留在远端 `dc_runs/phase4_live_provider/`。详见[阶段执行记录](../plans/eda_platform_phase4_execution_2026_12.md)。
- Windows 发布检查暴露两项既有平台单测问题，聚焦修复后独立提交 `67b0c9a8`。Windows 专用包构建、静态资源校验与启动冒烟通过；本地输出仅用于平台验证，不提交产物。
- WP-13 提交 `ad2b0c94`。WP-14 完成两轮检视和 27 项契约测试，公共方法/Schema/位宽/escaped/引用/污染键与日志边界验收通过，单独提交；WP-15 代理、客户端与 IR 转换继续开发。三份用户未跟踪原计划保持原内容。
- WP-14 提交 `5e034aa6`。WP-15 完成两轮交叉检视与修复，严格回环安全代理、无 CLI 凭证、取消/超时/DTO 客户端、不可变 IR 与直接自动装载已接入；修复无源文本历史、混合来源追加丢 IR、层次模板遗漏 pin 事实及原生容量/停止竞态。
- WP-15 最终单测 3220 通过/1 跳过、架构及文档通过；full-node mapped 47/47、违规 0，1024/4096/8192 三轮基准均 routed/违规 0。三宿主真实浏览器、原生 CTest 10/10、Windows 离线构建及 packaged EXE 的 Provider 代理实际冒烟通过。完整证据仍保存在远端，不提交日志/产物。
- WP-15 初始装载是有界模块定义快照；WP-16 继续按计划完成懒层次查询、远程局部子图与实时 timing。Mock/时序纯基础和独立 Yosys 参考实现并行准备，尚不签收 Phase 4。

- WP-16 两轮独立检视修复及最终验收完成：实时层级/ROI/版本与timing事务、typed源身份/Inspector/remote、有序STA、unknown引脚测量均闭环。跨realm RPC身份及Windows关闭响应502在最终平台检视修复，新增原异常/取消/边界回归。
- WP-16 最终全单测3404通过/1跳过；mapped47/47/违规0；三规模基准routed/违规0；Node/Python/Native真Chrome各9stage、glibc2.17/CTest10/10、Tcl8.5/8.6及Windows隔离包/实际EXE通过。完整报告见阶段执行记录，生成物不提交。
- 用户明确先完成开源侧；继续WP-16b、Snapshot/Mapping Compare与WP-18，不等待私有仓库。

- WP-16b 基线已独立提交 `61bfa645`，追加的真实历史 Snapshot Compare 已闭环：Yosys `proc@3 → abc@6` 通过标准 RPC 与实际 UI，13 个映射组、2 个 restructured；保持原29 SVG/29 Canvas、Tcl select/stat选中1 cell和零Verilog中间文件，不提供STA时不显示误导delta。
- WP-17 两轮独立检视修复涵盖source/lease与双侧事务、映射预算/事实/JSON原异常、旧异步隔离；实际浏览器又发现并修复modal遮挡、跨source历史Promise/render收据、退出快照后普通Compare旧choices和Timing/query/ref残留。canonical字段严格比较，取消及过期不误报。
- WP-17真实Node/Python/Native各9阶段全部通过，阶段合计26.367/28.791/25.271s（仅正确性记录）；包含五类SVG/Canvas实际像素色、N:M精确Focus集合、独立源/Timing、历史目录HTTP500保旧和恢复、JSON四类warning及实际Log/JSONL。pageErrors/源文件请求/凭证和原文泄漏均0。
- Node另验4份来自SVG/Canvas后端的A/B独立file://SVG，6/7 cells与映射配色一致且外部HTTP请求0；原AC-16默认Mock Node9/9、拥有边界聚焦22/22及真实ENOENT启动清理通过。原始报告在远端 `dc_runs/phase5_mapping_compare/`。
- 最终glibc2.17资源重新构建、ABI/CTest10/10/空PATH单文件通过，最终binary已用于Native9stage。Windows离线包/实际EXE代理验证通过，553 runtime files中552个SHA完全相同，`builtin_cell_catalog_notice.txt`仅CRLF转换，所有JS字节一致；ZIP SHA-256为`7d1887d0fa8db05c3a6a6cbfdfb1d3677d5574d7bd78aa29cfe42fa33467039f`。ELK/VIZ/GRAPHVIZ/EXPAT四份许可证SHA均与源原字节一致。
- 最终完整单测依据AGENTS远端容量例外在本机Windows运行，运行前已说明容量原因：3538 tests/3521 pass/17 skip/0 fail，75.603s（`dc_runs/phase5_unit_windows_cleanup_final.log`）。Linux两轮3532 pass/1 fail/1 skip，唯一未改动Overview 50ms断言84.11ms；远端独立114.68ms/固定CPU124.19ms，本机同fixture cold23.165ms。服务器load67.84、约64 runnable、64% user及多个非本任务Python满核证据保留，未改runtime/fixture/阈值；Linux平台特有测试通过，Linux计时失败不改写为完整通过。
- 本次index文本全LF；全仓另有6个既有CRLF/mixed冻结AIG研究资产受`-text`保护，均不在本次修改路径，原样保留，不声称全仓零CRLF。
- 最后清理诊断修复4项先红后绿，29/29及真实view9/9，旧scope/once/取消/日志sink失败通过；最终三host9/9已复验。Windows full-node mapped47/47/违规0，三规模各3轮benchmark routed/违规0，pipeline中位423.0/1507.9/3583.2ms；架构552模块/1524边和文档1456 links均零违规/缺链。远端mapped3项45s超时及原Overview失败按容量例外保留。同一原生CMake维护脚本在host Clang14＋GCC11标准库下通过，仍保留90/120s限制及原GCC超时。WP-17及开源Phase4–5按[阶段记录](../plans/eda_platform_phase4_execution_2026_12.md#最终门禁与开源侧签收)随本次提交签收；WP-18预留契约已提交`4be39cb8`，私有Adapter由内部仓库独立签收。

## 2026-11-12 — v1.4.0 UI 改造版发布验收

- 用户授权提交本轮UI与文档并推出正式版本；版本升至1.4.0，更新README、CHANGELOG、使用教程和Linux指南中的当前版本及升级说明。明确暂存52个相关文件，保留用户`.vscode/settings.json`修改，构建产物不进入Git。
- 从暂存树导出隔离源码快照；远端目录`/home/wzh/my_code/netlistGraphBuilder/release_v1_4_0_20261112`。1099/1099单测、UI浏览器9/9、56个文档相对链接、268模块/636边架构检查通过；无未解析依赖、越层或循环。
- Linux Release构建及CTest6/6通过，HTTP逐项核验内嵌资源并保留ELK许可；Windows由同一快照在本机.NET构建，EXE版本1.4.0.0，启动冒烟与270个运行时文件及随包文档哈希核对通过。
- 发布附件包含Windows ZIP、Linux x86-64单文件、可选ngb.tcl及各自SHA-256。Linux仍以glibc2.35为构建基线；Windows实际Chrome/Edge及125/150/200%缩放矩阵仍未人工核验。之前的v1.3.2试制包和验证记录保留为历史证据。


## 2026-11-12 — UI 工作台改造交付

- 按 `docs/plans/ui_workbench_redesign.md` 完成外壳、独立Navigator/Inspector、固定对象摘要与分页、Focused roots、A/B Compare、全局菜单/抽屉/帮助和独立UI偏好。main468行，门限470；不扩大legacy ports。
- 最终1098/1098单测；268模块/636依赖边架构无违规。UI专项9/9、原workbench/Liberty/process-log回归全部通过；五种CSS视口、30次picker、Compare实际SVG与Fit完整节点边界均验证。
- UI面板/页签/选择各20次p95为33.0/28.8/36.7ms，LongTask与纯UI新增布局均0；浏览器异常/失败资源/外部请求0。
- 默认native-layered全图mapped47/47，violations0/120；max38078ms，maxHeap686MiB。未改parser/layout/render源码或Simple冻结边界。基线与候选interaction对照留远端，不宣称稳定性能提升。
- Linux最终CMake/CTest6/6；Node/Python launcher通过。Windows本机发布编译/HTTP冒烟通过，270个运行时文件与ELK许可逐项哈希一致；完整单测在mfs-remote运行。
- Windows ZIP：`dist/NetlistGraphBuilder-v1.3.2-win-x64.zip`，SHA256 `98859e84e984e20e9bf111406c7158f5f817566eafaa00cf029db0c921ed39cd`。未对外发布、未stage/commit/push，原.vscode/settings.json修改保留。
- 人工Windows Chrome检查因Computer Use无法确认当前URL被中止，真实Windows浏览器与125/150/200%缩放矩阵未验证；不会把Linux紧凑CSS尺寸冒充该结果。最终报告/截图在ignored dc_runs/ui_workbench_redesign，完整产物在远端ui_workbench_redesign_20261112。

## 2026-10-21 — Linux single-file/CMake/EDA maintenance

Maintained current README, guides, architecture and status documents without rewriting historical experiments.
Hardened native process/state ownership and concurrency; added bounded HTTP and ready-only stdout.
Added root/standalone CMake, UTF-8 asset manifest dependency, configurable install and Tcl ready/status/stop helper.
Linux strict C++11/-Wall/-Wextra/-Wpedantic build passed; CTest5/5 (9 native cases plus CMake/Tcl suites),
npm815/815, Node/Python launcher E2E and114 relative project Markdown links passed.
Fixed existing launcher E2E's Linux python vs python3 portability failure. Windows-only isolated compile/smoke passed.
Remote build/output: /home/wzh/my_code/netlistGraphBuilder-linux-maintenance-20261021.
No layout/performance work or release/push; ABI/old toolchain/browser/commercial EDA matrix remains unverified.
See docs/plans/linux_launcher_maintenance.md for scope, evidence and remaining limits.

## 2026-10-15 — Review before master merge

Reviewed default/async/workspace/physical-tree/index/validator/static entry and commit scope. Fixed one
original-index vs filtered-index bug in physical tree selection; added independent connectivity/ownership/
permutation/immutability assertions instead of copying the same error from a frozen old reference.
Version1.1.2. Remote SSH banner timed out, stopped precisely identified own hung connections; used documented
local exception. Windows/Node24.12.0 full810/810, original47/45000ms/no-collapse/hard47/47 hard0/0,
max19401ms/heap sample1403MiB,604-file freeze equal; runtime d448cbee. Simple benchmark1K/4K/8K hard0.
Windows1.1.2 compile/launcher smoke passed. Retain Linux1.1.1 DP020 failure, no stability claim or perf restart.
Excluded local settings, .workbuddy, scratch debug scripts, dc_runs and dist from the commit.
Detailed review: docs/reports/anchor_merge_review.md. Merge only local master; no implicit origin push.

## 2026-10-15 — Explicitly authorized H08 default promotion and development summary

Current branch dev. User explicitly requested H08 as default after acceptance, then requested a development
summary. Added shared providerDefaults for app/registry/EDA, retained Simple failure fallback and explicit
session preferences; H08 product label no longer Experimental. Algorithms unchanged.809 full units pass;
browser fresh/EDA/Compare H08 defaults and explicitSimple refresh compatibility passed. Windows1.1.1
compile/smoke/211src hashes/license passed, old1.1.0 untouched. Formal47 regression finishing independently.
Summary: docs/reports/anchor_development_summary.md (research, failures, architecture, acceptance, limits).

Final default-promotion regression:46/47, hard0/0 on completed cases; DP02045110ms timeout at original
45000ms, stage=layout. Runtime1e60ad934082b90828784fa7f13b2b7c1f95282bb237c072e855560e43d4d29b;
604 files before/after and local/remote exactly equal, H08 engine JS unchanged. Preserved failure and
explicitly reopened1.1.1 full-graph timeout gate, no tuning or repeated-until-green run. Default request
implemented; do not call the new version fully green. Summary prominently records both versions' evidence.

## 2026-10-15 — Final human acceptance

User replied “可以通过” to the final sop001/eq006/dp002 overall and fixed-window review.
All agreed H08 visual and engineering gates are now closed. Recorded final acceptance in checklist,
product report and plans; no algorithm/runtime/package changes, no redundant heavy rerun.
Scoped conclusion: agreed ELK readability on declared flat-netlist support and acceptance corpus.
Simple remains default; no general performance/memory guarantee, commit, push or external publication.

## 2026-10-15 — H08 product cutover and offline package

- Human accepted11 drawable mechanism scenes. Existing Native ID atomically selects H08; Simple default
  unchanged.22 legacy modules moved intact to tests/reference (relative imports migrated), runtime
  architecture guard blocks return; current comparison tool uses the registered provider.
- Real browser caught ELK-ID-only async scheduling and first-graph-null stats during session startup.
  Fixed both shared UI boundaries and added guards/executable pending-to-complete stats regression.
- Actual SOP015 Single57/60 Ready H08; move/reset restored exact node HTML and all path geometry.
  Exported96892-byte standalone SVG with57 nodes. Compare left drag left right completeSVG unchanged;
  reset restored both route sets. H08 session restore and rapid ELK→H08 replacement passed.
- Final runtime52a93b928fe1bd4177d6a5437a4906188a5fa6110d80efe04cae725c4112929b:
  807 core/integration tests, original47/45000ms/no-collapse/hard47/47, hard0/0,
  max41897ms and largest per-case heap sample1137MiB. Preserve previous runs, no stability claim.
- Windows-only local capability exception: existing release script withSkipTests (full unit on remote),
  compile+launcher smoke+real package browser H08 Single/Compare+override/reset passed.210src hashes and
  ELK license identical; ZIP has229 entries, H08+ELK license present, no retired/research modules.
  Local1.1.0 ZIP40f1808776e67e9085da9f701f64098ba559da94601f83946f75357abdbb63fe,
  918971bytes; no external publication or commit. Existing older packages untouched.
- Final mapped-strata visual review remains pending; preparing faithful compressed completeSVG and
  topology-chosen canonical windows. Mechanism approval is not approval for every mapped layout.
  Current detail: docs/experiments/elk_anchor_product_cutover_20261015.md.

Final append: benchmark Simple1024/4096/8192 routed/hard0, layout232.2/1603.9/6642.4ms. Added only
non-runtime product-review exporter+test; full808/808, same runtime, local/remote603 files exactly equal.
Formal47 before/after equal; allH08 engine JS equal to the frozen six-product visual source. The mapped
review page is complete/inspected,916KB lossless compressed completedSVG only copied locally. Sent final
human review question for sop001/eq006/dp002; no overall acceptance or default promotion without decision.

## 2026-10-15 — Fixed H08 static entry ready for visual acceptance, no UI promotion

- Delivered clone-importable h08.js, package0.3.0/baseIR1.1.0/profile1.0.0 with normalized immutable
  public hints, independent profile digest and one named ordering policy. No Node/source compiler in
  runtime closure. Static/research full phases and public DTOs match; real browser module smoke PASS.
- First static bcbd7b34 original47 failed46/47 (dp020 timeout); unpinned and physical-core-affinity
  research/static controls all timed out at45000ms. Kept every failure; invalid dp-vs-datapath ENOENT
  diagnostic excluded explicitly. No claim that environment or static entry alone caused failure.
- Captured full actual P3 (87MB remote,41079 nodes/93556 ports/46782 inter-layer edges). V8 attribution
  justified exact zero in-layer score guard plus ordinal first-member heaps in P1. Frozen old references,
  full actual P3 output/digest,100 P1 graphs and mutable/accessor/scratch mutation cases all equal.
- First optimized d8b34b32 original47/47, max37600ms/heap sample1318MiB. Final named-policy runtime
  8c24f7d7697e3f01d1b3f151086c95220b4dc35f0208a480a936a43c1da4429a original47/47,
  hard0/0, unchanged45000ms/no-collapse, max40534ms/heap sample543MiB; before/after all equal.
  Do not turn these snapshots into a performance or memory stability guarantee.
- Final802/802 including candidate Single/Compare, overrides, SVG export, Search-first and cancellation;
  corrected shared workspace signal forwarding. Added review-export-only2 tests ->804/804, runtime hash
  unchanged (full file-set diff exactly the two new non-runtime paths). Six product geometry/SVG and11
  drawable mechanism geometry/SVG remain exact H08. Correction: earlier corpus12/12 was12 reports,
  including one non-visual P5 probe, not12 completed visual graphs.
- Provided common-actual-bounds11-scene review page with source digest and viewport manifest; user visual
  answer pending. Existing SOP015/5404 and EQ1471 approval remains scoped and inherited only by exact
  geometry/SVG. Do not replace the UI registry, remove old Native, bump application version or release
  before visual admission. Current app remains1.0.1/Simple default; Windows compiler available, old
  dist artifacts untouched. No staging/commit/publication. All heavy diagnostics remain remote.
- Primary next entry: docs/plans/anchor_acceptance_checklist.md; full evidence in the static extraction
  experiment. Broader performance work remains paused; DP020 gate work stops after this pass.
- Final same-runtime Simple benchmark1024/4096/8192 routed hard0, layout222.8/1605.2/6848.5ms;
  not candidate performance evidence. Local/remote final599 files exactly equal after restoring the
  remote's existing historical README, without modifying it. New H08 usage is in the separate design doc.

## 2026-10-15 — H08 implicit identity and P3 group mechanisms extracted

- Static runtime modules now own implicit endpoint splitting, measured group-band forecasting,
  scoring, fixed candidates and weighted sweep units. Research entries re-export identical functions;
  the controlled dynamic phase compiler remains research-only, not the shipping entry.
- Kept exact valid-input identity, tolerance, candidate/score/order semantics and phase evidence.
  Invalid group state emits P3 PhaseError; missing endpoint emits adapter PhaseError.
- Focused15/15 and Linux unit792/792 passed, including shared function identity and browser-safe
  transitive dependency checks. Six complete geometry/evidence/SVG products remain byte-identical H08;
  synthetic12/12 hard-passed, new visual reviews still pending.
- Independent frozen runtime629344499694846ec937b3114c79ed36eb1068c710972cc792fae67fe0118c45:
  original47/47, failed0, hard0/0, unchanged45000ms/no-collapse, maxLayout41710ms/heap444MiB;
  before/after source hashes equal. Logs/results remain remote dc_runs/h08_static_groups_*_20261015.
- Still pending fixed/versioned static H08 entry and phase wiring, then UI/workspace integration and
  Windows offline release. No provider switch, old-engine deletion, staging or commit in this batch.
- Normal Simple benchmark full-node1024/4096/8192 routed hard0, layout219.8/1761.6/7313ms;
  default-provider evidence only, not a candidate performance/stability claim.

## 2026-10-15 — H08 static helper extraction and shared P3/P5 measurement verified

- Extracted the unique physical-anchor adjacency and structural ordering-key functions into offline
  runtime ES modules; research controls re-export the same functions. No production policy/UI switch.
- P3 group-band forecast and P5 routing now share measured layer widths/local-x alignment, preserving
  exact incidence/arithmetic and forecast exclusions. Added identity, diagnostic, margins, duplicate-edge,
  disconnected/empty layer, immutability and permutation tests.
- Linux unit789/789; six complete product geometry/evidence and SVG bytes remain exact original H08.
  Synthetic corpus12/12 hard-passed (new visual gates pending). Normal Simple full-node benchmark
  1024/4096/8192 routed hard0, layout198.7/1546.9/6037ms; not a candidate performance claim.
- Final frozen runtime e889fb38e6e0926e9e88bfc010f23fd91cbd1052ed10cbc28c250c8e98eebfd8:
  original47/47, failed0, violations0/0, unchanged45000ms/no-collapse/hard, maxLayout37469ms/heap800MiB.
  All before/after files match. First extraction independently47/47, max37666ms/heap455MiB; both runs retained.
- Evidence: docs/experiments/elk_anchor_static_extraction_20261015.md. Still pending versioned static
  P0/P3 policy and complete H08 entry, then UI/workspace and offline Windows release. No staging/commit,
  provider promotion, old-engine removal or broader performance work in this milestone.

## 2026-10-13 — T07 latest frozen original47 passed, static delivery still pending

- Same runtime ea0bb197b16b988f24ea71de946ed3b3b6f0ff25c66c95baf6dc2ca7ff128421 complete revalidation47/47, failed0, hard violations0/0, original45000ms, no-collapse. Max layout40236ms/heap540MiB; all source/runtime before/after equal. Full result stays remote dc_runs/t07_same_runtime_47.
- Preserve T06 same-runtime sop004 timeout and T07 old/current control timings; a successful complete run does not establish stable performance in every environment. No best-run selection or failure deletion. Current Linux unit785/785, exact six-product geometry/SVG and specified H08 visual approval retained.
- Next work: version H08 P0 structural/implicit identity, P3 public order-group policy with shared measurement, and P5 physical-anchor semantics as offline static modules. Then shared UI/workspace integration and Windows offline package verification. Research Node source-rewriting compiler is not shippable runtime. No UI cutover, staging, commit or release in this milestone.

## 2026-10-13 — T06 original46/47 shifted failure; T07 controlled regression audit

- T06 ea0bb197 original47 completed46/47: dp020 passed42159ms, sop014 passed23425ms, completed hard0; sole failure sop004 original45s timeout. Before/after source/runtime equal. Normal simple-layered1024/4096/8192 routed hard0, layout215/1519.1/6553.7ms. Do not call this an overall gate pass or discard the new failure.
- Added explicit research-only legacy-wire-tree exact-URL substitution to frozen prior tree module. Scope test, small worker complete non-telemetry control and Linux785/785 passed. No runtime file overwritten by the diagnostic, no fallback deployed.
- Same-environment original45s sop004 old tree16309ms/current16722ms both routed; complete non-telemetry output equal. One pair does not establish cause or rule out slowdown. A single complete same-runtime original47 frozen revalidation is running, preserving all preceding failure records and not selecting the best run. No further runtime change, UI cutover, staging or release.

## 2026-10-13 — T05 attribution corrected; T06 physical-tree trace representation verified

- Adapter timing disproved the provisional final-validator attribution: dp020 labels227ms, physical build8993ms, bounds37ms, final validation606ms. Complete actual11398-edge wire-build input captured remotely (4.3MB); output5119 routes/127269 segments. V8 SetAdd14.2%,79.3% of its main caller from physical-tree target trace; raw profiles remain remote, not acceptance timings.
- T06 retains original Dijkstra/heap/tie/parent calculation and all ownership ordering, fallback, cycle guards and raw index-gap behavior. First Map-epoch representation was fully equivalent but only a small observed speed difference; further interns the completed tree's traversal keys into source/parent/epoch arrays. No coordinate or search-policy change.
- Frozen full references, focused2/2 and Linux785/785 passed. Actual full-input pair preserves every route field; wall9579.6→7547.2ms/CPU13811.8→11547.7ms, one pair only, not a statistical speed guarantee. Six full product geometry/evidence and completed SVG remain exact H08 equivalents.
- Runtime ea0bb197b16b988f24ea71de946ed3b3b6f0ff25c66c95baf6dc2ca7ff128421 original47/45000/no-collapse/hard running frozen; default-provider benchmark queued serially. Previouse0d473b6 original46/47 remains separate. No UI/static promotion/commit/release.

## 2026-10-13 — T04 original47 reached46/47; T05 validation capture controls passed

- T04 runtime e0d473b6a38a3f52ec9f326d7ba361f1e88aaf6889b27e7a15386aab0148d393: original47/no-collapse/hard/45000ms finished46/47, onlydp020 timeout. sop014 passed27874ms, completed hard0; source/runtime before/after equal. Normal simple-layered1024/4096/8192 full-node routed hard0, layout244.7/1740.9/7345.2ms. No UI/static promotion/release.
- Preregistered T05 captures the first complete actual validateLayoutGraph input in research-only loader with explicit opt-in V8 serialization. No onPhase/observe, reduced graph, omitted check or increased whole-worker timer. Capture controls preserve full Map/Set/undefined/-0 input and result identity; real sop001 worker all non-telemetry output exact. Full Linux unit783/783 passed.
- Actualdp020 capture is running under original45s. Captured-phase standalone validation is diagnostic only, not a substitute for the remaining whole-worker gate. Runtime algorithms have not changed during T05.

## 2026-10-13 — T04 server restored, aligned snapshot and six products verified

- SSH recovered. First grouping version was output-equivalent but regressed independent2048 wall 20.965→31.240ms; preserved that failure and revised representation so unique owners retain direct records, creating proxies/order maps only on a repeated frozen owner. All nine fixed A/B groups preserve exact candidates/counts. Revised shared2048 wall16.538→1.330ms, independent2048 wall21.062→16.191ms; mixed/small regressions and noise remain reported, not a blanket speed claim.
- Hash audit found old remote source missing the user's existing pin-concatenation updates and a required tc fixture, explaining 775/781 counts. Synchronized exact local implementations without editing them, supplemented the existing fixture, and expanded research freeze to the entire durable fixture directory with a regression test. Initial two ENOENT tests are retained as synchronization failures, not hidden.
- Aligned Linux unit782/782 passed. All six full products retain exact geometry/evidence and byte-identical SVG against original H08; this runtime e0d473b6a38a3f52ec9f326d7ba361f1e88aaf6889b27e7a15386aab0148d393 inherits only the specified user visual approval.
- Original47/45000ms/no-collapse/hard gate is running frozen, normal default-provider benchmark queued serially afterward. No UI/static promotion/release or commit. One malformed shell-variable diagnostic never ran a valid case and is excluded; explicit-path dp020 timing reaches final validation without a success verdict.

## 2026-10-13 — T04 local correctness completed, SSH transport still unavailable

- Read-only diagnostics confirmed mfs-remote resolves to server.zexiwang.top:11022, DNS A 10.195.91.216; TCP failed before SSH authentication. This does not distinguish server outage from DNS/routing problems. No network, SSH or credential configuration changed.
- Recorded the remote-unavailability compute exception before a limited local fallback: complete Windows npm test passed 781/781 in 11538ms, including determinism/fixture/foreign-index regressions. No local large-case, benchmark or generated output workload was run. This count belongs to current local source, not the preceding Linux770 snapshot.
- Remaining T04 acceptance: synchronize/freeze restored remote workspace, same-process index benchmark and original45s diagnostics, six complete product geometry/SVG comparisons, original47 and normal benchmark. No further algorithm changes are stacked before that evidence. Previous whole-worker evidence remains 45/47; UI/static promotion/release unchanged.

## 2026-10-13 — T04 foreign-net index implemented, remote verification unavailable

- Preregistered owner-aware grouping at the shared spatial-index boundary based on sop014's measured validation cost. Added opt-in foreign-net axis queries and bounded counts; retained original geometry predicates, duplicate/reversed segments, ordered diagnostics and all validation passes. Existing user changes in shared index/validator were preserved.
- Local lightweight focused tests 5/5 (355ms), syntax checks and diff-check passed. Tests compare frozen references on mutable/accessor keys, append/remove/replace/compact/rebuild, same-object duplicate insertions, NaN keys, negative padding, limits, input immutability and strict 2px/ULP reversed near-axis segments. Fixed-scale benchmark prepared but not run.
- Multiple SSH probes to mfs-remote failed with connect timeout, including the attempted original45s phase timing command, which did not start remotely. No new files were transferred, no heavy local fallback was run. New snapshot full unit, geometry/SVG, original47 and normal benchmark remain unverified. Latest whole-worker evidence stays the preceding frozen 45/47 snapshot, not this new source; neither snapshot is fully admitted. No UI cutover, staging or release.

## 2026-10-13 — T03 indexed rank/traversal storage and visual inheritance

- Replaced private ordinal rank lookups, adjacency and tight-tree reached sets with indexed storage. Preserved rank insertion/discovery order, full tight-tree rebuilding, all edge/pivot choices, arithmetic, diagnostics and budgets. Public ranks remain a Map; saved the preceding implementation as a frozen reference.
- P2 focused 9/9; complete unit 770/770. Alternating same-process lookup-320 diagnostic retained 68 pivots and exact full results; median wall 29.684→18.833ms and CPU 60.174→18.826ms. These bounded measurements do not establish the original whole-worker gate.
- Six actual products retain complete geometry/evidence and byte-identical completed SVG against H08. This snapshot inherits the user's specific SOP015/5404 and EQ1471 visual acceptance. The unchanged 47-case/45s/no-collapse/hard gate is being rerun on frozen source; UI and static promotion remain pending.
- Completed that frozen gate: 45/47, dp020 and sop014 timed out at the original 45s; all completed cases have zero hard violations. Source/runtime hashes match before/after. sop004 passed at 30941ms, sop015 at 28493ms. Historical 44/47 and 43/47 remain distinct snapshots. Normal default-provider benchmark runs separately; this is not overall completion.
- Runtime digest 5b7bdc64f5a2f877e0e09d09801b26dc6565729e0c56e035a5cc21d034428652. Normal simple-layered full-node benchmark 1024/4096/8192 completed with zero hard violations; layout 203.8/1644.2/8000.8ms. All current verification jobs finished; no staging, UI cutover or release.

## 2026-10-13 — H08 focused visual acceptance received

- User explicitly answered“可以通过”to the displayedH08 SOP015/5404 independent-tree andEQ1471 overall readability gate. Record that specific visual approval, not an inferred overallELK-level or release approval.
- Six actual product completegeometry/ranking evidence andSVG were byte-equivalent toH08 at frozena7848ef2; unit765/765. Subsequent performance versions must rerun that equality check to inherit the approved view. Full47 strict gate remains unpassed; UI/static promotion/release remain pending.

## 2026-10-13 — T03 exact identity representation changes under verification

- T02 four45s profiles completed with533-file frozen identity. Corrected provisional attribution: eq011 StringEqual55.4%,97.5% fromP5 candidate collection, notP2. Other three cases showP2 tree/rank Map hotspots, withP3 costs also present.
- First isolated change internsP5 segment identities, retaining raw-ID orientation and exact serialized-pair order. Old full enumerator differential plus pinned/random/disjoint tests4/4; completeunit761/761. Unprofiled eq011 still times out at original45s, so not a solved gate. Full47 run remains frozen remotely; early added timeouts overlap completeunit load and require exclusive recheck, not acceptance.
- Second preregistered change preparesP2 identity interning in a separate remote scratch directory only. All ranks/evidence/diagnostics must be decoded exactly; pivot choices, cut arithmetic, peel/balance and original iteration budget unchanged. Not yet synchronized into the running47 snapshot or accepted.
- No UI cutover, static package promotion, user visual acceptance, staging or release. Prior43/47 and production46/47 remain historical distinct snapshots.

## 2026-10-13 — T02 four-timeout performance work resumed in scope

- Previous assistant explicitly asked whether to resume the four remaining timeouts and necessary performance verification; user replied “持续开发直到结束”. Proceed on that scoped authorization, announced upfront: onlydp020/eq011/sop014/sop015 admission hotspots and required verification, not unrelated performance work. Original47/no-collapse/45s/strict validator unchanged.
- Baseline is H08 research43/47,531-file frozen, production404874. Plan bounded45s V8 sampling of the exact research worker; do not enable onPhase recording, because it switches algorithms to full event capture and can materially alter cost. Raw profiler logs and processed summaries stay on the Linux server.
- No implementation changes before evidence. Optimizations must preserve full layout/route signatures, canonical input and policy; original hard checks are not skipped. User visual acceptance and static contract/package promotion remain separate gates.

## 2026-10-13 — H08 research cycle closed without production admission

- ExactP5 physical-anchor sharing removed clk regression while preserving9 actualP0-P4 checkpoint hashes per SOP/EQ/clk/dp002; no node moves or seed changes. Latest six product and11 drawable synthetic hard checks passed; EQ fragments0, dp002 reset4. Logic crossings and hidden-label costs remain documented.
- Latest531-file frozen fullunit759/759; same-file/runtime comparison equal, production404874. Strict47/45s research run43/47, hard total0 among completed, timeoutsdp020/eq011/sop014/sop015. Previous no-alias39/47 and production46/47 are distinct snapshots, not overwritten or combined. No profiling/benchmark/timeout increases.
- Visual review pack saved actual completed SVG views: EQ overall/root/fourbranches andSOP overall/5426root/5404tree600+1200, same scale, complete labels andbridges. Local loopback5193 remains for deliverables; browser tabs5/6 marked deliverables. No user visual sign-off inferred from assistant inspection.
- Research artifacts retained; prototype does not meet production admission. No source runtime/package/contract change, no UI cutover, staging, deletion or release. Required next authority: performance pause must be explicitly reconsidered to work on4 timeouts/benchmark before final delivery; visual opinion is also outstanding. Stop before crossing those boundaries rather than declare the project finished.

## 2026-10-13 — C01 strict review failed; H08 isolated prototype running

- Original47 fixtures/45s strict research worker finished39/47; eight timeouts dp020/eq011/eq012/sop004/sop011/sop012/sop014/sop015, completed hard total0.528-file frozen before/after equal. Production historical46/47 remains distinct. No profiling, timer changes or benchmark.
- H08 implementation lives only in isolatedphysical-anchor snapshot. Exact anchor+net keys add canonical star links to scratch P5 adjacency; P0-P4 ports/lineage remain unchanged. Same-P4 test initially compared scratch edge array order; corrected it to canonicalize that preserved lookup annotation and additionally assert complete P5 nodes/edge geometry/events equal under permutation, without weakening any geometry tolerance.
- Pinned `orthogonal/HyperEdgeSegment.addPortPositions` confirmed recursion through `getConnectedPorts`; alias-sharing remains an explicit project policy, not source exact. Focused H08 comparison started after unit boundary checks.

## 2026-10-13 — H07 factor result; H08 hypothesis registered

- Fixed clk K-only preserves logical length25409459 and physical crossings1535; P-only produces40936322.791/163968, K+P40951682.791/163968. Input digest641506 unchanged. P dominates the regression; no fanin hint exists for net-root views, so C01 grouping is not its cause.
- P5 `routing_segments.js` currently joins ports only by edge endpoint connectivity, not equal measured anchors. Hypothesis (explicit project adaptation, not an ELK bug): independently identified logical implicit ports may share the exact physical node/side/anchor/net in P5 without changing P0-P4 identities. Predeclare one generic alias-connectivity policy, exact-coordinate keys (no tolerance tuning), per-boundary indexed representative links rather than all-pairs; different nets/nodes/sides/points never alias. All hard validators and source split/slot mechanisms remain authoritative.
- Do not implement/sync until the current47-case frozen run finishes. Then add minimal coincident/distinct-port, different-net, different-point, immutable/permutation and same-P4 causal tests, run full products/corpus. Failure remains research evidence, not a threshold change or fixture-specific branch.
- Execution placement revision before implementation: current47 run reached42/47 and remains frozen; use a separately inspected `/home/wzh/my_code/netlistGraphBuilder-physical-anchor-20261013` snapshot for H08 rather than edit/sync its source. This permits independent work without invalidating the old run. Copy source/fixtures only, excluding dc_runs and generated artifacts; retain production404874. Local research draft updates will be synced only to the new directory.

## 2026-10-13 — C01-04 closed; H07-FANOUT started

- Unit/singleton mixing hypothesis validated in all four predeclared combinations; no extra candidates or relaxed budget. Actual all candidate39523<=39662. Four EQ branches/root600, common overview androot2400 browser review saved; trial is not visually approved or product registered.
- C01-05 exposed clk regression: baseline/all length25409459→40951682.791 and unique physical length345316→35721294. Baseline/key/ports/key+ports2² isolation now preregistered; reuse already completebaseline/all with same input and run missingK/P, no fixture-conditioned policy. Source/runtime remain frozen during ongoing47-case correctness run.
- Current unit757/757,528 files before/after match. The combined research proposal remains unaccepted, not a completed product milestone. Performance is still paused.

## 2026-10-13 — C01-05-REVIEW started

- C01-04 four combinations all achieved EQ0 with original admission thresholds. All mode EQ length6487779.694/logical crossings31135/physical22984, versus ELK6194000.043/31878/21187: remaining costs must be visible, not averaged away. Full units757/757,524-file freeze unchanged.
- Predeclared broadened research verification: existing synthetic corpus through the same compiled module, all six Focused/mapped products, rename-only plus node/edge permutations, source/formal separation and same-scale EQ overall/four branches/root. No UI integration or production code changes.
- Local storage/compute exception is solely browser visual review, which remote Linux cannot render in the user's app. Reuse byte-identical existing local ELK/baseline SVGs; copy only new trial SVG and small node positions. Use browser automation under computer-use guidance, not native app control (disabled). Local preview binds loopback only; no uploads or publication.
- Expanded research corpus completed11 drawable synthetic scenes (plus1 explicitly nonvisual probe), threeFocused and three mapped strata hard=0; latest757 units/526 files unchanged. All-mode P3 unit-sweep39523<=39662 selected, predicted/final fragments0 and relative x errors0. Next predeclared correctness gate reuses the exact47 fixtures/original45s worker and strict validator with only provider substitution; timeouts remain failures and are not optimized.

## 2026-10-13 — C01-04-UNITS started

- User requested persistent development. Next falsifiable hypothesis: locking nonmember/dummy slots in C01 grouping is an artificial restriction; moving atomic group units together with singleton nodes may reduce the measured crossing conflict. This is a P3 soft-policy experiment, not a source-equivalence claim or post-layout packing.
- Before implementation, inspect pinned ELK constraint-group barycenter/ordering semantics; add exactly one named unit-sweep candidate with the existing crossing budget and authoritative constraints unchanged. Test minimal interleaved singleton, membership permutation, immutable graph and complete P5 for G/G+K/G+P/all. No seed search or performance work.
- Baseline remains the completed eight-mode experiment, runtime404874,754 units. Server outputs remain under `/home/wzh/my_code/netlistGraphBuilder-elk-quality-20261012/dc_runs/`; no UI cutover/release authorized by this step.
- Source inspection confirmed full-layer reinsertion of weighted constraint groups; the source layout-unit property concerns north/south dummy nodes, so fanin units remain an explicitly labelled adaptation. Added one replacement fourth `unit-sweep` candidate and3 focused tests; four product comparisons and frozen full unit run started on mfs-remote. The exported upstream directory is not Git; clean pinned source was read from `elk-research-28e5173` without mutation.

## 2026-10-13 — C01 factorial complete and admission conflict localized

- All eight predeclared G/K/P modes completed SOP/EQ/dp002 products, all hard=0; single-factor old failures reproduced. Group sweep alone reduced EQ fragments12→0, logical crossings39406→35653, with +11.9% logical length. K+P/all reset50→4 but EQ13 and additional wire cost; no production admission inferred.
- Candidate-level probes identified rejection, not missing hint propagation: K group-sweep2642 exceeds2243 baseline; all40190 exceeds39662. All grouped policies satisfy constraints and achieve0 fragments, but violate original crossing budget. Forecast relative x errors remain0. No thresholds relaxed or seed searched.
- Frozen754/754 units and522-file before/after match, runtime404874 unchanged. Subsequent report summarizer and factor probe flags require renewed verification. Detailed table in `docs/experiments/elk_quality_group_continuity_20261013.md`.
- Performance pause, historical dp02045s failure, UI cutover and visual sign-off remain unchanged. No release, staging or deletion.

## 2026-09-24 — ELK G0-G3 implementation prework started

- The implementation gate remains closed. This round creates research/test infrastructure and contracts only;
  it does not modify `src/layout/`, tune the rejected Native implementation or begin ER-04.
- ELK-G0 records exact source provenance and the clean replacement boundary. ELK-G1 must execute the pinned
  upstream Java implementation and serialize real intermediate graph state after P1 through P5; final elkjs
  output, prose and hand-authored expected coordinates do not qualify.
- ELK-G2 will add a stratified, machine-readable corpus so synthetic mechanism cases localize failures before
  focused and mapped designs assess product behavior. ELK-G3 will freeze versioned phase ownership and schema
  contracts before any production module is written.
- Heavy build and oracle execution will run on `mfs-remote`; the durable harness, manifests, schemas, commands
  and small normalized results belong in this repository. The third-party checkout remains read-only evidence.
- Packaging decision (2026-09-25): keep the first accepted implementation in browser-native JavaScript and expose it
  as a self-contained static ES-module package that works immediately after clone. C++/WebAssembly is deferred until
  an accepted implementation and benchmark prove a compute bottleneck; it must preserve the same versioned protocol.
- G0 closed with an explicit pinned-source, supported-scope, replacement-boundary, behavioral-rewrite, package-mode
  and plan-vocabulary checklist. It opens no production work by itself.
- G2/G3 closed with a 17-case, three-tier corpus covering 52 named mechanisms, a 1.0.0 P0-P5 ownership contract and
  a 1.0.0 machine-readable snapshot schema. `node tools/research/elk_phase_oracle/validate_artifacts.mjs` verifies
  JSON, unique cases, source paths/size strata, P1-P5 coverage and required contract sections.
- G1 boundary bootstrap now executes the pinned Java processor schedule. `oracle_smoke_001` produced 23 real
  processor snapshots across P1-P5 and restoration. Two independent Tycho `clean verify` runs passed (JUnit 1/1)
  and yielded identical SHA-256 `3371fc93732395c39a85755c62236a2f731d0690edd63782b433abb788d75f51`.
  The normalized snapshot is checked in under `tests/fixtures/elk_parity/oracles/`; the dependency-free
  `validate_oracle.mjs` checks schema and graph references. G1 remains open for P3/P4/P5 internal decisions and
  complete resolved options, as recorded in `docs/experiments/elk-phase-oracle.md`.

## 2026-09-24 — ELK-R02 source audit and clean replacement planning started

- User rejected further local patching and requested a source-grounded ELK implementation study followed by
  a plan. This round changes documentation only; layout code, thresholds and tests remain untouched.
- Corrected NLR-V03's status: its 96 px local separation gate passed, but that did not establish ELK-level
  visual quality. On the exact sop015 `_5426_` 3/3 graph, ELK/Native measure 12/7 visual columns,
  18,654.75/41,274 total routed length, 28/228 crossings and 28/187 physical crossings. NLR-V03 is retained
  as a failed experiment rather than erased from history.
- ELK-R02 will inspect fixed commit `28e5173243cab0cf4e2c9816c803bc0d5c47ab24` through `git show`, avoiding
  the remote checkout's unrelated working-tree changes. Scope includes processor scheduling and data contracts,
  not just similarly named classes. ELK-P02 will be written before any new implementation starts.
- Acceptance: every proposed Native phase maps to verified ELK source behavior or is explicitly labelled a
  project adaptation; the plan names deletions and stop conditions and forbids gap/coordinate/fixture tuning.
- Scope correction after user review: P5 may not be treated as a downstream adapter or presumed-reusable
  router. ELK-R03 re-audits the complete orthogonal routing implementation, including its ordering and x-width
  decisions that affect visual quality. The current Native `router/` is now replacement scope by default;
  reuse would require a later phase-by-phase equivalence proof, not the other way around.
- Source closure: audited ELK's default greedy P1 cycle breaker, common network-simplex feasible-tree/cut/pivot
  implementation, both barycentric port distributors, BK node-type spacing matrix, and the complete orthogonal P5
  path through long-edge restoration. Recorded exact upstream behavior separately from deterministic adaptations.
- Plan decision: build a separate `src/layout/anchor_layered/` P1-P5 pipeline, advance only through phase-local oracles,
  cut over once, and delete the entire superseded Native cycle/rank/proper/order/place/pack/router implementation.
  The current router is frozen evidence, not a reusable base. Plan is ready for user review; no production code was
  changed during ELK-R02/R03/P02.
- Plan audit found six material process gaps: no executable upstream intermediate-state harness, no stratified parity
  corpus, no reviewed versioned phase schemas, no mandatory reference-versus-production differential workflow, no
  fixed-viewport visual sign-off protocol, and no explicit product-integration/cutover rollback gate. It also found
  stale P2-P4 wording in a P1-P5 plan. ELK-P03 closes the written process and keeps implementation entry closed until
  G0-G3 artifacts actually exist; documentation alone does not satisfy those entry gates.

## 2026-09-24 — NLR-V03 recursive exclusive-subtree placement completed

- Replaced the one-hop Focused placement grouping with topology-derived nested subtree groups. For a single
  Focused root, fanin nodes are grouped by their nearest downstream real parent and fanout nodes by their
  nearest upstream real parent; proper-layer dummies inherit unambiguous membership. Shared membership is
  deliberately left shared rather than assigned to an arbitrary tree.
- The grouping is a memoized DAG traversal and feeds the existing deterministic overlap resolver. It adds no
  graph-size-proportional retry, coordinate rule, fixture name or instance-name condition. A synthetic
  branching regression proves nested siblings receive distinct groups and that reversed node/edge arrays
  produce identical assignments.
- Converted the sop015 96 px TODO into a required acceptance test. Native now leaves exactly 96 px between
  the two measured `_5404_` input-tree frontiers, up from 32 px; vendored ELK remains the 124 px visual
  reference. The connection `_5404_ -> _5426_.S` and zero-violation routing are independently asserted.
- Remote focused Native suites pass 11/11; layout determinism and repository fixture gates pass 5/5; the
  complete unit suite passes 665/665. A full-node Native hard-validation run of `sop_015` routed all 10,799
  edges across 5,141 nodes with zero validator violations.
- Browser automation reached the live local application, but its browser bridge cannot attach a local file
  to the file input. Geometry comparison and the durable acceptance test therefore provide this round's
  visual evidence; no screenshot is claimed. Performance optimization remains paused by user direction.

## 2026-09-24 — NLR-V02 sop015 exclusive-tree visual diagnosis started

- New acceptance scenario: `tests/fixtures/mapped/sop/sop_015_mapped.v`, Focused cell `_5426_`.
  The expected visual distinction is that the `_5426_` S-input producer `_5404_` forms an exclusive tree,
  and `_5404_`'s own input cones remain visually separate where topology does not overlap.
- Plan: reproduce the exact Focused graph under Native and vendored ELK, record topology-derived tree/shared
  ownership, layer order and positioned bounds, then identify the earliest Native phase that removes the
  separation. No fixture name, instance name or absolute-coordinate exception will be accepted.
- Acceptance: the scenario is durable in the focused comparison/test boundary and the diagnosis distinguishes
  observed facts from the proposed general mechanism.
- Extended `tools/compare_eq012_layouts.mjs` with `--fixture` and a general `--node-neighborhood` report so
  the same-source comparison is not tied to eq012. The `_5426_` 3/3 graph contains 51 assigned fanin nodes:
  49 exclusive and two shared. ELK and Native both keep immediate owner groups contiguous, so the previous
  `fragmentedGroupCount === 0` assertion was necessary but not sufficient for visual acceptance.
- Measured nested frontiers below `_5404_`: ELK places `_5363_/_5364_/_5365_/_5369_` and
  `_5380_/_5389_/_5392_/_5402_` in separate intervals with 124 px between their bounding boxes. Native
  leaves only its ordinary 32 px node gap. Native also places the independent `_3870_` branch only 32 px
  after the second interval. This reproduces the reported visual loss without using screenshots as the
  sole evidence.
- Root cause: `BuildFocusedMembership()` assigns ownership only from the Focused root's immediate branches,
  so all 45 nodes below `_5404_` share one flat owner. `ResolveBalancedOverlaps()` therefore cannot apply
  `groupGap` between `_5404_`'s nested exclusive trees. In addition, `PlaceAlignmentBlocks()` skips
  `CenterRecursiveTrees()` whenever any proper-layer dummy exists, while this focused graph necessarily has
  long-edge dummies. Native consequently reduces the nested topology to one ordered column plus minimum gaps.
- ELK does not need instance-specific tree recognition. Its proper layering keeps long edges represented in
  every crossed layer, layer-sweep ordering retains adjacent topology, and Brandes–Köpf aligns median
  neighbours/port anchors into blocks before constrained compaction. Dummies participate in that process
  rather than disabling it, so the child requirements create visible whitespace around independent branches.
- Strengthened the focused acceptance test to prove `_5404_` drives `_5426_.S` and added a TODO visual gate
  requiring at least 96 px between the two nested frontiers. The focused test result is 3 pass, 0 fail,
  1 TODO; the TODO records the current 32 px failure. NLR-V02 is complete and NLR-V03 is the planned generic
  recursive exclusive-subtree placement change.

## 2026-09-24 — NLR correctness closure, performance pause and visual decision

- Added same-net hyperedge dummy merging between crossing minimization and placement, preserving logical
  dummy-chain ownership. On full-node `dp_002`, proper-layer placement nodes fell from 12,072 to 6,142 and
  the shared validator reports zero hard violations.
- Hardened routing without fixture-specific rules: orientation-specific spatial-index queries, SCC-local
  residual cycle handling, complete-scene atomic commit validation, exact tap-overlap preservation and a
  bounded final exact-tap enforcement pass. `dp_003` now routes all 2,995 logical edges with zero shared
  hard violations; one conflicting approximate crossing preference remains an internal ordering diagnostic.
- The complete remote unit suite passed 662/662. A 90-second full-node, no-collapse mapped run passed all
  47/47 fixtures with zero missing/disconnected/hard violations; maximum layout time was 81.653 seconds and
  maximum heap use was 724 MiB.
- Complete-scene validation reduced generated 1K/4K/8K layout time to 0.244/2.495/11.524 seconds from
  0.820/10.439/47.252 seconds, with every size routed and zero violations. The mapped performance run was
  intentionally interrupted when the user directed that performance work be paused; it is not acceptance
  evidence and NLR-11's performance gate remains open.
- Browser review used the same `eq_012_mapped.v` source and focused queries. For `_1471_` depth 3/3, Native
  produced 8,304 x 21,132 versus ELK 6,374 x 32,161 and Simple 5,938 x 28,646. Native therefore exceeds the
  explicit 6,600 width gate. The `clk` depth 1/1 view is 5,993 x 29,346: focusing the selected net shows a
  coherent shared trunk, junction and branches with no diagnostics, but the whole fitted view remains too
  vertically compressed to be readable.
- Decision: NLR-12 visual acceptance fails. Native Layered remains user-selectable as Experimental, Simple
  remains the default provider, and no default cutover or release claim is made.

## 2026-09-23 — Native Layered continuation audit and first NLR-11 whole-graph gate

- Preserved the existing dirty working tree and user-owned `.vscode/settings.json`, `.workbuddy/` and
  debug tools. Continued only the Native Layered routing track.
- Created the isolated remote test copy
  `/home/wzh/my_code/netlistGraphBuilder-native-layered-20260923`; the older 2026-09-20 remote snapshot was
  inspected but not overwritten.
- Full remote unit suite passes 656/656. This includes both exact eq012 Focused acceptance scenarios,
  provider permutation tests, NLR router tests and the architecture gate proving that the retired Native
  candidate/channel router is deleted and cannot be imported.
- First NLR-11 full-node gate used `dp_002_mapped.v`, Native Layered, no collapse and hard validation.
  All 1,393 logical edges received geometry and all 652 physical nets committed atomically; there were no
  missing trunks or rejected nets. Layout still finished `unroutable` because validation capped at 256
  different-net `net-overlap` violations. Routing took about 14.2 s of 17.4 s total; planning took about
  11.8 s for 6,794 segments and 56,616 dependencies. The plan was truncated, retained 1,010 violated hard
  constraints after cycle handling, and emitted 3,472 residual-cycle diagnostics.
- Conclusion: NLR-01 through NLR-10 are implemented and the old missing/disconnected-net failure is fixed,
  but NLR-11 is not accepted. The next code change must address dense hard-dependency/cycle handling and
  same-coordinate tap separation; raising candidate bounds, relaxing the validator or adding a hidden
  fallback is not an acceptable fix.
- The first Native 1K/4K/8K one-run benchmark exposed a separate zero-work cliff: the generated chain has
  zero initial crossings, but crossing minimization still executed all eight median sweeps. At 8K that
  phase alone took 36.9 s of a 58.4 s layout. `MinimizeCrossings()` now returns immediately when the
  canonical initial order is already at the mathematical lower bound of zero; a focused regression proves
  that it performs zero sweeps and preserves the exact order.
- After the change, focused Native crossing/provider/eq012 acceptance tests pass 7/7 and the complete
  remote suite passes 657/657. The same one-run benchmark remains routed with zero violations at every
  size: layout time changed from 1.46/16.43/58.39 s to 0.90/8.75/36.67 s for 1K/4K/8K. Crossing time fell
  from 0.59/7.94/36.90 s to 0.003/0.019/0.026 s. The remaining 8K cost is now dominated by routing commit
  (19.58 s), routing-graph/geometry construction (about 7.81 s combined) and placement (6.55 s); NLR-11
  therefore remains open rather than treating the zero-crossing fast path as whole-performance acceptance.

## 2026-09-18 — ELK-S08 next-round visual acceptance planned

- Trigger: browser review showed that eq012 Focused `cell:_1471_`, depth 3/3, still presents the right-side
  DFFs as a tight top-to-bottom stack. The prior round's 0 missing/0 violations and small bounds improvement
  therefore do not satisfy the user's visual objective.
- Reproduced current evidence: Simple selects `balanced` at 6,346 x 25,984. Its placement score improves
  only from 2,909,654 to 2,907,856. The `symmetric-fanout` candidate reduces raw height to 19,780 but loses
  aligned edges (452 to 5) and raises port delta from about 2.78M to 6.53M, so it is rejected.
- Decision: do not tune the current adjacent-layer fanout preference or weaken its score. The next round will
  first model deterministic multi-layer branch blocks, then place sibling blocks around a root spine with
  explicit whitespace, followed by branch-aware trunk/tap routing.
- Acceptance change: a centered minimum-gap column no longer passes. Completion requires machine metrics
  plus a same-query, same-viewport browser comparison showing orderly symmetric branches and regular nets.
- Planned artifact: `docs/plans/elk-symmetric-branch-development.md`; steps ELK-S08 through ELK-S12 are
  registered in `docs/plans/execution-plan.md` before implementation.
- Risks: branch ownership for shared logic, placement/routing objective conflict, and accidental Whole-path
  cost. Stop rather than introduce fixture names, unbounded search, relaxed validation or hidden regressions.
- Status: planned; no implementation code changed in this entry.

## 2026-09-18 — ELK-S08 implementation started

- Branch: switched from `master` to the existing `dev`, both initially at `c6dc1f5`.
- Preserved user-owned `.vscode/settings.json`, `.workbuddy/`, `tools/debug_flex.mjs`, and
  `tools/debug_sop015.mjs`; they are outside this round's staging scope.
- First action: extend the exact eq012 comparison boundary with topology-derived branch, whitespace and
  route-regularity diagnostics before changing placement. This freezes a falsifiable visual baseline and
  prevents another aggregate-score-only completion.
- Status: ELK-S08 / SBP-01 in progress.

## 2026-09-18 — ELK-S08 baseline closed; first branch-band candidate accepted

- Added topology-only controlled-sink diagnostics. A controlled sink has both a high-fanout shared source
  and a bounded-fanout primary data parent; no cell type, fixture name or instance identity is used.
- Exact baseline: Simple's two 128-sink right columns had 0 large gaps and mean primary alignment error
  847.506. ELK had 9 large gaps per column, maximum gap 5,442, and mean alignment error 42.526.
- Added a bounded candidate that propagates primary data-parent rows and inserts a 192-pixel separator after
  each topology-ordered band of 16 controlled sinks. The same band geometry propagates across adjacent sink
  layers rather than being added twice.
- Current exact result selects `controlled-branch-bands`: 6,274 x 26,888, 7 large gaps in each 128-sink
  right column, mean alignment error 228.195, 0 missing routes, 0 validation violations, horizontal-first and
  horizontal-endpoint ratios 1.0, and outer routes 2. The previous accepted result was 6,346 x 25,984 with
  no branch gaps and outer routes 4.
- The current candidate raises logical crossings from 89,259 to 128,448 and physical crossings from 2,831
  to 3,264. This is not final acceptance; SBP-04 must improve branch routing/order rather than hiding it.
- Rejected experiment: moving the focused root plus its three-level fanin block to the high-fanout hub axis
  created 25 missing routes. The generic experimental primitive and unit test remain isolated, but it is not
  connected to the default candidate. Root-spine centering will resume only with routing-channel evidence.
- Verification: focused branch/eq012 tests pass; full `npm test` passes 618/618.
- Status: ELK-S08 complete; ELK-S09/S10 in progress; browser final visual gate remains pending.

## 2026-09-15 19:00 +08:00 — ELK-S01 started

- Goal: establish a reproducible Simple-versus-ELK baseline for `eq_012` Focused net `clk`, fanin/fanout
  depth 1, before changing layout or routing code.
- Basis: the user reports strong ELK symmetry and severe Simple top-packed placement/unroutable behavior.
  The repository already records broad mapped `missing-route` and `wire-route-disconnected` failures, so
  the exact target view must be isolated from the full-corpus history.
- Planned actions: preserve the pre-existing `.vscode/settings.json` modification; create `dev`; read the
  repository layout contracts and prior eq012 investigations; identify or build a deterministic focused
  runner; collect layout/route metrics for both providers.
- Expected artifacts: `docs/experiments/eq012-simple-elk-baseline.md`, raw small diagnostic summaries kept
  out of Git when generated, and an updated ELK-S01 result in the execution plan.
- Acceptance: both providers use the same source graph/query/policy; results record graph size, layout
  bounds, routing status, hard violations and soft quality metrics.
- Known risks: ELK is asynchronous; existing eq012 tests may model an older root selection or spacing;
  full mapped tests have known historical failures and cannot substitute for the focused baseline.
- Actual actions so far: inspected Git status on `master`; observed only the user-owned
  `.vscode/settings.json` modification; created and switched to branch `dev`; read the global project,
  layout skill, architecture, design, Stage 8 and research-workflow constraints.
- Status: in progress.

## 2026-09-15 20:10 +08:00 — ELK-S01 deterministic baseline measured

- Added `tools/compare_eq012_layouts.mjs` and the `analyze:eq012-layouts` package script.
- Confirmed both providers receive the same 1,540-node, 2,050-edge Focused graph for net `clk`, depth
  1/1, with collapse disabled.
- Measured Simple at 13,307 x 88,324 with zero missing routes and zero hard violations. Measured ELK at
  8,524 x 98,440 with zero missing routes and four adapter-side endpoint violations.
- Identified the direct Simple placement cause: `placeInitialNodes()` resets every level to the same top
  margin and packs its nodes downward; subsequent passes only partially compensate.
- Recorded the full baseline and its interpretation in
  `docs/experiments/eq012-simple-elk-baseline.md`.
- Status: baseline measurement complete; screenshot/visual evidence remains part of implementation
  verification.

## 2026-09-15 20:25 +08:00 — ELK-S02 exact-source research started

- Verified that the repository already contains the required runtime bundle at
  `vendor/elkjs-0.11.1/lib/elk.bundled.js` and the adapter at `src/layout/elkLayoutProvider.js`.
- Matched elkjs 0.11.1 to ELK commit `28e5173243cab0cf4e2c9816c803bc0d5c47ab24` from the official
  release record.
- Created a temporary sparse source checkout only to inspect the original Java implementation, copied it
  to `/home/wzh/open_source/elk-research-28e5173`, verified the pinned commit there, and removed the local
  temporary checkout. It is research material, not a new project dependency.
- Initial source trace confirms the layered phase chain: layer assignment, layer-sweep crossing
  minimization, Brandes-Kopf node placement, and per-gap orthogonal routing through hyperedge segments.
- Status: in progress; exact transferable invariants are being extracted before Simple code changes.

## 2026-09-15 21:10 +08:00 — ELK-S01 through ELK-S03 closed

- Completed browser inspection of the exact eq012 Focused `clk` depth-1/1 scenario. ELK is retained as a
  placement/order golden; its adapter has four endpoint validation violations and a focus-navigation
  mismatch, so exact routing geometry is not an acceptance target.
- Finished the pinned ELK phase trace. The transferable mechanisms are scored layer sweeps,
  median-neighbor alignment blocks, bidirectional compaction, and post-routing-slot gap sizing. The ELK
  busy-gap pairwise dependency builder is rejected because it conflicts with the repository's bounded
  routing invariant.
- Extended the comparison runner with compact per-channel capacity evidence. The Simple hub-to-cell gap is
  12,560 pixels although the interval allocator needs three lanes and 96 pixels. Raw logical fanout
  preallocation is duplicating the later physical-net capacity plan.
- Recorded the implementation design, complexity bounds, tests, and stop conditions in
  `docs/plans/elk-inspired-simple-roadmap.md`.
- Status: ELK-S01, ELK-S02, and ELK-S03 complete; ELK-S04 implementation begins with scored ordering and
  balanced vertical compaction.

## 2026-09-15 22:00 +08:00 — second scenario measured, plan replaced

- Added the second acceptance scenario: eq012 Focused `cell:_1471_`, fanin/fanout depth 3/3 (787 nodes,
  1085 edges). Measured Simple 4,940 x 26,016 with 6 missing routes and 12 hard violations; ELK
  6,374 x 32,160 with 0 missing routes and 6 adapter-side endpoint violations.
- Re-measured the `clk` depth 1/1 scenario with change sets A–C applied: Simple is now 1,043 x 88,244 with
  0 missing routes and 0 violations, down from 13,307 wide in the pre-change baseline.
- Identified the architectural root cause: Simple does not maintain a proper layering. 50.3% of edges in
  the `_1471_` scenario span more than one layer and 512 span nine, because `assignSimpleLevels()` uses
  longest-path ranking and pins every boundary input to layer 0, and because no long-edge dummy nodes are
  inserted. The consequence is 6,128-pixel outer channels, 214 outer routes (19.7%) and 2x ELK's crossings.
- Traced all 6 unroutable edges: three are nine-layer edges, three are unit-span edges whose focus-input
  source was displaced out of its layer column by the locality passes.
- Read the pinned ELK source for `GraphConfigurator`, `LongEdgeSplitter`, `NetworkSimplexLayerer`,
  `OrthogonalEdgeRouter`, `OrthogonalRoutingGenerator` and `Layered.melk`. Confirmed the exact gap-width
  formula, that `postCompaction` / `nodePromotion` / `highDegreeNodes` are all disabled by default, and
  that greedy switch is inactive above 40 nodes.
- Rewrote `docs/research/elk-layered-layout-routing.md` at source-verified depth, added
  `docs/experiments/eq012-1471-depth3-baseline.md`, and replaced the roadmap with
  `docs/plans/elk-parity-layered-pipeline.md`, a six-stage proper-layering pipeline.
- Added `tools/inspect_layer_spans.mjs`, `tools/inspect_long_edges.mjs` and
  `tools/inspect_unroutable.mjs` with `analyze:*` npm scripts.
- Noted that `dist/` is a stale v1.0.1 build from 2026-09-14 and does not contain any current `dev`
  layout change; a packaged-app run shows pre-change Simple.
- Status: research and plan complete; no layout code changed in this step.

## 2026-09-16 — plan and implementation audit

- Verified pristine `master` at 536/536 tests and the mixed experimental working tree at 552/555. The
  three failures were introduced by the experiments; the earlier “pre-existing” classification was wrong.
- Removed the coupled A/B/C prototypes from the default runtime path and restored their changed fixture
  assertions. Kept S1 and the S2 ordering primitive as isolated research code, both disabled by default.
- Corrected `stripDummyNodes()` from a per-dummy bidirectional scan to linear nearest-real passes and kept
  partially projected edges visible to downstream diagnostics.
- Corrected the architecture: cycle breaking must produce a reversible oriented-edge view, and long-edge
  placement/routing capacity must use one carrier per physical net and boundary rather than one lane per
  logical branch. Chain routing belongs at the atomic physical-net group boundary.
- Re-measured clean defaults. Scenario A is 13,307 x 88,324 with 0 missing/0 violations. Scenario B is
  33,504 x 25,952 with 5 missing/13 violations/123 outer routes; ELK is 6,374 x 32,160 with 0 missing and
  six adapter endpoint violations.
- Expanded default suite now passes 554/554 on the isolated Linux workspace.

## 2026-09-16 — S04 cycle orientation and physical carrier foundation

- Added iterative, deterministic SCC discovery and a reversible layout-oriented edge view. Only edges
  inside a cyclic SCC may be reversed; ordinary DAG edges retain their semantic direction, and self loops
  remain available to the router while being excluded from layering constraints.
- Added one carrier record per `(physicalNetKey, occupied-column boundary)`. A 3-branch fanout crossing
  three boundaries creates three carriers, not nine, and each carrier records the logical branches still
  crossing that boundary.
- Added permutation, restoration, self-loop, fanout-sharing and invalid-direction tests. Focused layered
  tests pass 24/24; the complete default suite passes 560/560 on Linux.
- These modules are not yet connected to the default layout pipeline. The next step is a layout-internal
  `LayeredGraph` that combines oriented edges, logical ordering references and physical carriers without
  mutating Netlist IR.

## 2026-09-16 — S04 LayeredGraph assembled

- Added the layout-internal `LayeredGraph` builder. It combines reversible oriented edges, feasible
  levels, logical long-edge chains, ordered layers and physical-net carriers while retaining the original
  graph and real edges unchanged.
- Preserved the semantic physical-net key before reversing an edge for layout; otherwise a reversed
  feedback edge would be regrouped under its target and could not be restored atomically.
- Added whole-object permutation and immutability tests plus the unit-span segment invariant. The default
  provider still does not consume this structure; activation waits for carrier placement and join-back.
- Complete Linux suite: 562/562 passing.

## 2026-09-21 — Native routing redesign research and planning

- Trigger: the Native full-node `dp_002` run completed in about 5.6 seconds after removing an accidental
  quadratic block-rank scan, but reported 128 missing logical routes and 24 disconnected physical routes.
  The failures are concentrated in high-fanout `clk` and `rst_n` nets. Focused scenarios had previously
  reached zero hard violations, so the remaining failure is a whole-graph routing-model problem.
- Rejected direction: continuing to extend the old per-edge H-V-H/dogleg variant list. It had already
  grown beyond a small policy and still allowed partial physical-net publication.
- Source work: verified ELK commit `28e5173243cab0cf4e2c9816c803bc0d5c47ab24` on `mfs-remote` and read
  the orthogonal router, hyperedge segment/dependency/cycle/split classes, west-to-east bend generator,
  hyperedge dummy merger and long-edge joiner.
- Finding: ELK routes connected boundary hyperedge segments atomically at the segment model level. Slot
  ordering precedes geometry; boundary width follows actual slot count; bend generation is not a search.
- Decision: Native will receive a separate ELK-style router under a new internal boundary. The existing
  `channel_allocation.js` and `physical_net_routing.js` will be quarantined and then removed from the
  Native provider after the replacement vertical slice passes. They will not be imported as fallback.
- Adaptation: ELK's unconditional segment-pair dependency loop and random cycle-breaking cannot be copied.
  Native will use indexed conflict discovery and stable topology keys, with one bounded split pass.
- Outputs: expanded `docs/research/elk-layered-layout-routing.md`; integrated NLR work packages in
  `docs/plans/native_layered_development.md`; registered NLR-R01/NLR-P01/NLR-I01 in the execution plan.
- Status: research and detailed planning complete; implementation has not started under the new plan.
- Audit: re-verified the research note against ELK commit `28e5173` on `mfs-remote` (phase defaults,
  GraphConfigurator conditions, network-simplex parameters, LongEdgeSplitter, melk spacing, BK selection,
  routing thresholds/penalties, slot numbering, west-to-east geometry, splitter dependencies). All source
  claims hold except the P5 width pseudo-code, which omitted `xpos += leftLayer.size.x` and simplified the
  external-layer condition; both are corrected.
- Corrected plan gaps: added NLD-04A (hyperedge dummy merging before placement, matching ELK's
  `HYPEREDGE_DUMMY_MERGER` before P4), named the dynamic critical-conflict threshold for NLR-03/04,
  pinned the critical-cycle trigger to at least two critical dependencies in NLR-05, listed explicit
  forbidden/allowed imports for the NLR-10 architecture test, and renamed the router module
  `physical_net_commit.js` to `net_commit_gate.js` to avoid confusion with the shared validator.

# 2026-10-05 — ELK white-box phase oracle instrumentation

- Kept production layout unchanged. The pinned-source research harness now records P2 network-simplex weighted span,
  P3 sweep candidates, P4 BK directional arrays and selection, P5 per-boundary dependency/slot states and actual
  width, plus 173 resolved Core/Layered options. Snapshot schema advanced to 1.1.0.
- Added direct upstream P5 critical-conflict/split probe. It observed two opposed critical dependencies, one feedback
  choice and a split at coordinate 5. The manifest now has 18 cases and 54 mechanisms.
- Two independent remote Tycho `clean verify` runs passed JUnit 2/2 and produced identical smoke/P5 JSON hashes
  `7187a2a605d895a539a3eb468a5ab7b7ded09c27d73186f3391180f7804c55e3` and
  `b4864abcc3040ed8fda6c2965737bec5332c0ad2b938e1b30bbdfe96dce6ccc1`. All three local artifact/oracle
  validators passed. G1 still awaits stratified graph inputs and lineage review; ER-04 remains gated.

## ELK-G1A start — stratified oracle expansion

- Objective: generalize the research-only harness from `oracle_smoke_001` to a chain and fork/join graph while
  preserving the same pinned processor schedule and schema. Plan: give both cases explicit manifest inputs and
  digests, export their complete snapshots, then validate deterministic outputs and dummy lineage. This precedes
  any production algorithm changes.
- Known risk: the current harness contains smoke-specific IDs, net mapping and milestone expectations. A generic
  exporter must not conceal missing processors or fabricate intermediate state.

## 2026-10-08 — ELK-G1A completion

- Generalized the upstream Java exporter for `chain_4` and `diamond`, retained real P1-P5 processor steps, and
  added exact graph/digest entries to the manifest. The output has 22 snapshots per case; P2 objectives are 3 and
  4 respectively. The chain has five P5 boundaries and the diamond four.
- Found and corrected the smoke oracle's dummy lineage: ELK numeric dummy designation was not a source ID. The
  serializer now derives dummy-node and dummy-port lineage from incident logical edges. The validator checks those
  identities and all edge→physical-net mappings at every snapshot; both long-edge dummies in smoke trace to
  `e_ca` and `e_af` as expected.
- Two remote Tycho `clean verify` runs passed JUnit 3/3 with byte-identical outputs: smoke
  `f62601effc367ca2843901168754c45600a947a73b33e255900ae514a5e3268a`, chain
  `446897e49f1588e283ed35e7fdbafa4036b17d4edc7f9b7543c9b17216a9df14`, diamond
  `26ff3d6e96fb50f2e992603f255f3c075acff397092c527214634623d1aa8732`; P5 mechanism hash stayed
  `b4864abcc3040ed8fda6c2965737bec5332c0ad2b938e1b30bbdfe96dce6ccc1`. Remote build/logs remain under
  `/home/wzh/my_code/elk-layered-phase-oracle`; only normalized JSON was copied back.
- ELK-G1A is complete. G1 remains open for nontrivial long-edge/port-order mechanism graphs and actual Focused
  sop015/eq012 extraction. Next planned step is ELK-G1B; production rewrite is still gated.

## ELK-G1B start — reconvergent long-edge mechanism

- First action: materialize `reconvergent_long_edge` as an explicit graph with a direct long edge and multiple
  short paths to the same sink. Run the same pinned P1-P5 harness and require at least one lineage-checked long-edge
  dummy in its snapshots. This isolates source-to-dummy behavior beyond the original smoke input.
- Acceptance: manifest digest, complete phase events, dummy lineage, two identical remote outputs and all validators.
  Focused product graph extraction remains a separate unfinished part of this gate.

## 2026-10-08 — ELK-G1B long-edge checkpoint

- Materialized `reconvergent_long_edge` as an explicit five-node/six-edge manifest graph. Two remote Tycho runs
  passed JUnit 3/3 with identical JSON hash
  `c27c1cb72d7a33f1895dcf39ba68e732cc9c3928fb9a271be61ff0695ee525cd`.
- ELK produced three long-edge dummies after splitting, two belonging to direct `e_ad`; all were absent after
  restoration. The oracle validator now asserts these facts and verifies source-edge lineage for every dummy.
- This closes only the long-edge mechanism slice. ELK-G1B remains in progress for port-order and actual Focused
  product graphs; ER-04 remains gated.

## ELK-G1B port-order checkpoint start

- Objective: materialize `multi_port_fanout_hyperedge` with one shared source port/net and four ordered target
  ports, then run the pinned P1-P5 oracle twice. Require the source physical-net identity and port ordering to
  survive snapshots, and check P5 hyperedge/junction observations without assuming they must be nonempty.
- After this synthetic mechanism, inspect the real Focused graph extraction/API boundary for sop015. Do not
  hand-build a lookalike product graph or modify production layout code in the research harness.

## 2026-10-09 — G1 entry closure and ER-04 start

- Captured sop015 `_5426_`, depth 3/3, through the actual `buildModuleWorkspace` and `ElkLayoutProvider` input
  boundary: 57 nodes, 60 edges, exact FIXED_POS port geometry, source hash and query. The pinned Java oracle
  produced seven layers, P2 objective 64, 31 P3 events, four BK candidates and eight P5 boundaries.
- Validated `_5404_.ZN -> _5426_.S`, all original node/port IDs, all logical/physical edges, and every dummy's
  incident-edge lineage. Fixed-port fanout retains one shared source port and ELK's clockwise WEST port ordering.
  Corrected synthetic node constraints to match declared FIXED_ORDER. Harness 1.3.0 reads source IDs from ORIGIN.
- Two remote clean builds passed JUnit 4/4 with identical outputs. Current canonical sop015 hash is
  `1e80f34509b30bb39286680572d3e443c975b9bd3a81b18d27c439c809a97abf`; fixed-port fanout hash is
  `a9a2ca00502d473fef84a68876fe1cdd5f33aa04c9eb601ec2ba5e8226eaca8a`. Prior hashes remain historical;
  canonical port IDs changed in harness 1.3.0, with stage geometry unchanged.
- G1 entry is closed under the stated minimum complete-phase criterion. Remaining corpus/eq012/visual review
  belongs to the respective production phase and ER-10/13 gates; no additional synthetic cases block ER-04.
- ER-04 starts with independent immutable P0 records and weighted sink/source/max-outflow P1. Stable canonical
  tie order is the documented adaptation to upstream seeded RNG. Tests will compare cycle-free cases and a
  unique-outflow cycle against upstream, check reversal/self-loop lineage and graph permutations, and forbid
  imports from the rejected Native algorithms. Heavy checks run in an isolated remote project snapshot.

## 2026-10-09 — ER-04 closure and ER-05 start

- Implemented P0 immutable canonical geometry/identity/policy and portable SHA-256 input digest, then weighted
  sink/source/max-outflow P1 with preserved original endpoints and a self-loop side table. Six pinned upstream
  orientation graphs match; input permutations, direction priorities, cancellation, invalid references and the
  package's no-old-Native-import boundary pass six focused tests.
- Isolated remote snapshot `/home/wzh/my_code/netlistGraphBuilder-elk-native-verification-20261009` passed
  `npm test`: 671/671. Full-node mapped regression is running separately; production provider cutover has not begun.
- ER-05 starts with an independent bounded exhaustive small-DAG reference, then a production tight-tree simplex.
  Re-read pinned feasibleTree/leaveEdge/enterEdge/exchange, subtree peeling and balancing. Use linear subtree
  divergence sums for cut values; preserve first-negative/first-minimum canonical ties and the source iteration
  bound. Accept balancing only when it preserves weighted optimality. No later-phase changes in this review unit.

## 2026-10-09 — ER-05 closure and ER-06 start

- Independent tight-tree simplex matches all six upstream objectives, layer counts and every original node rank.
  sop015 has objective 64 and seven layers. All 64 four-node DAGs and 32 weighted five-node DAGs match the
  bounded exhaustive reference; permutation evidence, leaf peeling and minimum lengths pass. Remote full suite
  passes 677/677. No production provider has changed.
- Full-node mapped regression completed against the existing Simple provider: incomplete routing and 45-second
  timeouts remain, including sop014/015. Logs remain in the isolated remote verification directory; these are
  baseline failures, not evidence about the unintegrated replacement.
- ER-06 uses audited LongEdgeSplitter and InvertedPortProcessor behavior: thickness-height intermediate dummies,
  zero-height same-layer helpers for reversed EAST inputs/WEST outputs, and lossless original edge/net lineage.
  The adjacency gate applies to inter-layer edges; upstream explicitly requires same-layer inverted-port edges.

## 2026-10-09 — ER-06 closure and ER-07 start

- Proper graph matches all six pinned LongEdgeSplitter and InvertedPortProcessor snapshots after allocator-independent
  lineage normalization, including dummy thickness/anchors, same-layer segments and reversed physical nets. Original
  ports and input data remain immutable. Corruption, permutation and nondefault thickness tests pass, 16/16 phase
  tests and remote `npm test` 681/681.
- ER-07 audits the complete layer-sweep schedule, node-relative/layer-total rank distributors, unknown barycenter
  interpolation, in-layer recursion, constraint groups and hyperedge crossing estimator. Fixed port order is not
  relaxed. Bounded topology-seeded attempts replace insertion-order-dependent randomization; retain only complete
  best sweeps. Hyperedge dummy merging belongs after P3, as in the pinned processor schedule.

## 2026-10-09 — ER-07/08 closure and ER-09 start

- P3 uses fixed clockwise ports, both audited rank models, in-layer recursion, unknown interpolation, weighted
  successor-group resolution and complete best-sweep retention. Six upstream final crossing estimates match the
  independent indexed counter; 192 arbitrary complete layer orders match the bounded pair reference. All six
  production sweep results are no worse than upstream. Port geometry/order and permutation evidence stay fixed.
- Four BK alignments include marked conflicts, roots/alignments, port-anchor inner shifts, block extents, sink/shift,
  an explicit dependency stack, longest-path class graph, threshold straightening and feasible minimum-height
  selection (with balanced-policy checks). For all six upstream fixed orders, all root/align/sink/innerShift/blockSize/
  shift/y arrays and four candidate sizes/feasibilities match exactly, not merely final bounds.
- Shared-net adjacent dummies merge with explicit one-to-many equivalences; original logical edges and immutable
  chains survive. A targeted long-fanout case and balanced/corruption checks pass. P1-P4 end-to-end permutations and
  spacing pass with no post-placement tree/group packing. Latest isolated remote full suite: 691/691.
- ER-09 starts with the required bounded exact all-pair dependency reference, then indexed production predicates,
  critical splitting/cycle resolution, slots, width, bend/junction generation and join-back. No provider cutover yet.

## 2026-10-10 — complete P5 candidate, package boundary and acceptance evidence

- Complete boundary-hyperedge pipeline now materializes slots, layer x, bends/junctions, dummy-chain join-back
  and semantic direction restoration. Indexed dependencies match all recorded boundaries and 160 bounded random
  inputs. An independent recomputing scan matches feedback decisions for all 4096 three-node weighted digraphs,
  including zero weights, critical-only mode and reversed input arrays. Critical splitting matches the pinned
  upstream probe; independent exhaustive split scoring is not yet closed.
- Fixed W/E self-loop processing reserves node margins before BK, then restores absolute loop geometry. Three
  additional pinned Java probes (opposing, same-side, nested/shared-source) match margins and final geometry.
  Their producer remains pinned ELK commit `28e5173243cab0cf4e2c9816c803bc0d5c47ab24`, harness 1.3.0,
  snapshot schema 1.1.0; these are auxiliary processor probes, not an expansion of the frozen 18-case manifest.
- Public offline `elk_native/index.js` returns only immutable complete validated graphs, with opt-in phase
  observations and cancellation. Whole disconnected components use the audited row placer, never connected
  tree packing. A regression proves asynchronous caller mutation cannot alter later components' P0 snapshots.
- The unregistered candidate adapter uses shared measurement/connection geometry (including bubble offsets and
  virtual hub ports), labels, physical wires and final validation. All three real Focused scenarios have zero
  hard violations. Current registry and old Native implementation remain unchanged.
- Remote full unit run: 714/714 after the input-snapshot fix and exhaustive feedback reference; independent feedback reference and
  existing determinism/fixture checks: 8/8. All computation ran in
  `/home/wzh/my_code/netlistGraphBuilder-elk-native-verification-20261009`; logs stay on the server.
- Same-run SOP `_5426_` 3/3: ELK/new visual columns 11/12, crossings 28/4, physical crossings 28/4,
  routed length 18654.750/25080.167 (1.344x), hard violations 0/0, fragmented groups 0/0. All frozen numerical
  gates pass. Local browser review at identical zoom shows distinct `_5404_` inputs; user visual approval remains
  open. New downstream placement differs from ELK and has longer wires; lower crossing counts alone do not close ER-13.
- Same-run EQ `_1471_` 3/3: ELK/new fragmented groups 13/14, including exclusive 12/13 and shared 1/1.
  This is not just shared-net reporting. The existing zero-fragment acceptance would reject ELK itself; ER-10
  remains unresolved. No validator/threshold change, group packing, UI cutover or old-code deletion is justified.
- Full 47-case candidate mapped verification started with `MAPPED_CASE_NO_COLLAPSE=1`,
  `MAPPED_CASE_PROVIDER=elk-native-candidate`, `MAPPED_HARD_INVARIANTS=1`. The harness now awaits provider
  results and exposes this candidate only in the test process. `dp_003` exceeded the unchanged 45-second budget;
  this is a failure, not an excuse to increase limits. Final corpus result remains pending at this entry.
- `dp_015` independently reproduces P2 `iteration-limit`: 1092 pivots, 1054 zero shifts, 59 negative cuts
  remaining. Diagnostics now retain counts and the last pivot without publishing intermediate geometry.
  A canonical-ID leaving-edge experiment passed all six P2 unit gates but still exhausted the same cap
  (1080 zero shifts, 208 negative cuts); it was rejected and reverted. ER-05 is reopened for the full-graph
  case. The ongoing corpus is diagnostic only: because that temporary experiment overlapped the run,
  it must not be reported as a frozen-version acceptance run, even for passing cases. Repeat after the fix.
- The completed diagnostic corpus reports 47 cases, 6 failures: `dp_003` timeout;
  `dp_015`, `dp_016`, `dp_020`, `eq_011` worker exits with P2 iteration exhaustion; `dp_017` one physical
  `wire-route-node-crossing` at `_0810_`. This is diagnostic evidence, not acceptance, due to the overlapping
  leaving-edge experiment described above. No final release or provider switch was made.
- The new bounded sparse-DAG exhaustion test additionally exposed `tree-cycle` during tight-tree extension:
  a newly tight DFS chord displaced an old tree edge, but the unvisited old edge remained in the tree map.
  Rebuild the selected tight DFS tree at each extension, retaining ranks but not stale edges. All six original
  P2 gates plus the new sparse/exhaustion boundary pass (7/7), followed by full `npm test` 715/715.
  Independently rerunning `dp_015` still reports the original 1092/1054/59 exhaustion: this fix does not close it.
- Pinned upstream `NetworkSimplex.leaveEdge/enterEdge` confirms first-negative/first-minimum decisions.
  Upstream's bounded main loop stops with feasible ranks at its iteration cap; our accepted development contract
  instead rejects a nonoptimal result. Changing that contract requires an explicit decision and truthful optimality
  diagnostics, not quietly returning partial/unchecked geometry or increasing the cap. EQ fragment policy was
  separately raised for user clarification; both acceptance questions remain open.

### 2026-10-11 — bounded ELK contract and frozen acceptance rerun

- Applied the user's standing ELK-standard instruction to the two previously raised contract questions;
  this is explicitly an interpretation, not an explicit choice returned by the user. Contract 1.1.0/package
  0.2.0 retains feasible P2 ranks at the original upstream iteration budget and exposes non-optimal termination
  in phase evidence/provider warnings. No budget increase, ranker fallback or hard geometry waiver was added.
- Fixed the adapter's final port-frame projection: `(node + port) + margin` differed by floating-point units
  from `(node + margin) + port`, placing a dp017 endpoint fractionally inside its body. Emit endpoint anchors
  from the shared connection-point helper on the emitted nodes; intermediate bends/positions remain unchanged.
  The strict physical validator is unchanged. All three actual Focused scenarios now assert exact anchors.
- Added independent critical-split free-area scoring and reconstruction reference tests: nine opposed pairs
  and 192 bounded seeded inputs, with permutation checks and rejection of unresolved critical cycles. Existing
  every-pair dependencies and 4096 feedback digraph checks remain. Full unit suite: 716/716 passed remotely.
- Fresh same-run SOP015: ELK/new columns 11/12, crossings 28/6, physical crossings 28/5, routed lengths
  18654.750/24936.167; both hard violations zero. New same-viewport browser review shows distinct `_5404_`
  input trees; output vertical order differs and creates longer connections. Screenshot is ignored local QA
  `dc_runs/elk_native_acceptance/sop015_contract11_tree_comparison.png`, not a checked-in fixture.
- Fresh EQ1471: four branches/two shared membership groups retained, fragmentation ELK/new 13/12.
  Replaced the contradictory zero-fragment development gate with same-run ELK comparison plus independent
  physical tree/no-cycle/no-fallback checks. No Focused group packing is introduced. New hard violations
  are zero in both EQ views; reference ELK itself has six/four adapter geometry violations respectively.
- Frozen production snapshot 47-case strict full-node rerun is in progress under unchanged 45-second worker
  limits. Do not claim corpus/release/cutover complete from the unit/Focused evidence above.
- Completed frozen rerun: 47 cases, 46 passed with zero hard violations, one failure `dp_020` at 45086 ms
  (original 45000 ms timeout). Largest successful layout was 30553 ms. ER-10 remains open; no cutover.
  All prior dp015/016/017 and eq011 failures are closed in this run. Diagnose dp020 without increasing budgets.
- Original dp020 worker independently timed out again at the unchanged 45-second boundary. Lightweight
  checkpoint logs show P2 about 12.4–12.7 seconds, P3 about 9.8–10.1, P4 about 1.7–2.4 and P5 about 2.3–3.0;
  an earlier partial log was initially misread as P4 stalling, corrected when later checkpoints arrived.
  One diagnostic adapter run completed zero-hard geometry, but this cannot replace the failing worker gate.
  Added a finite P4 alignment-cycle invariant; no invalid cycle was observed and no timeout fix is claimed.
- Migrated public adapter tests preserve immutability, escaped names, deterministic geometry/metrics,
  physical fanout connectivity, exact endpoints, empty input and cancellation/missing-node rejection (2/2 pass).
  Focused topology/reference tests pass 3/3; six upstream BK candidate comparisons and P4 suite pass 4/4.
- User explicitly chose **continue pausing performance and retain the failed state** after being offered a
  narrowly scoped dp020 timeout investigation/optimization exemption. Do not optimize this hotspot, increase
  the timeout or mark ER-10 complete. Registry, old algorithm deletion and Windows release remain untouched.
- Final post-change unit verification on mfs-remote: 718/718 passed, including determinism/fixtures and
  all new package/reference/adapter tests. This does not supersede the recorded 46/47 full-node gate.

### 2026-10-11 — ELK-QP01 后续计划文档开始

- 用户请求：将后续路线形成计划文档；本轮只写 Markdown，不执行实现、实验、性能优化或发布。
- 依据：重实现计划、源码审计、相位契约、18-case manifest 和本日志中的 718/718、46/47 证据。
- 方法：使用 project-lifecycle 的可证伪路线与记录闭环，以及 netlist-schematic 的分层、硬/软约束
  和同视口验证要求；不重排仓库，不修改技能、架构或运行时。
- 预期产物：`docs/plans/elk_level_acceptance_plan.md`；完成条件为任务依赖、证据口径、验收边界及
  性能暂停阻塞条件明确，引用与既有状态一致。本轮检查文档链接，不重新运行算法测试。
- 完成：计划已落盘，包含 Q01～Q08 与 T01、三项首批可证伪假设、逐场景证据冻结、同视口协议、
  硬/软验收、用户评审、切换/回滚和离线交付条件；同步 execution-plan 与重实现计划入口。
- 检查：九个相对引用目标均通过文件存在性核对；跟踪文档 `git diff --check` 通过。
  未运行 npm test、mapped 或 benchmark，因为本轮只有 Markdown 变更。原 718/718 和 46/47 是历史证据，
  不写成此次重跑结果。没有运行时改动、stage/commit/push 或发布。
- 收尾：ELK-QP01 仅计划文档交付 completed；Q01～Q06 仍 planned，T01/Q07/Q08 blocked。
  下一次开发从 Q01 清点冻结证据开始；性能继续暂停，不因计划文档生成而恢复。

### 2026-10-12 — ELK-Q01/Q02 开始

- 用户授权按计划持续开发；先执行基线冻结与覆盖扩展。性能暂停与 dp020 失败保留，未授权切换/删除/发布。
- 已检查本地 dirty 状态，保留所有旧工作和用户改动；只在研究工具、测试和证据文档范围推进。
- 使用 project-lifecycle 的记录闭环、netlist-schematic 的相位/硬约束边界及 linux-ssh-workspace。
  新远端目录 `/home/wzh/my_code/netlistGraphBuilder-elk-quality-20261012` 已确认不存在；旧验证快照与
  718/718、46/47 原日志仍存在，服务器 Node v24.16.0。
- 计划产物：当前文件 hash 与 18-case 缺口清单、冻结视觉标准、test-only 缺失输入生成器与同输入对照。
  正常 correctness 测试在服务器运行；不运行 profiler/benchmark，不提高正式 worker 超时。
- Q01 清点发现六个 generator-only 场景，只有六个完整 upstream 相位快照；split 和三项 self-loop
  probe 不混为完整图覆盖。新增 quality_baseline 工具记录实际 SHA-256，不倒填历史运行哈希。
- Q02 补齐六个 test-only 输入，三项生成器/inventory 测试通过；同输入的 11 个 synthetic 图均零硬违规，
  split probe 单列。`q02_synthetic_20261012` 运行前后文件 hash 一致。生产算法没有改动。
- 初次完整单元失败是新快照漏复制 examples；保留 `dc_runs/q02_unit.log`，补齐后
  `dc_runs/q02_unit_complete.log` 为 722/722。不是算法修复，也不是放宽测试。
- 首次浏览器发现 40×30 oracle box 被产品 BLACKBOX/pin 模板挤满；不能用该截图作可读性证据。
  研究工具改用 renderer 的中性节点 Scene，完整节点 ID、端口锚点/标记与短显示 pin 名均保留，
  全 canonical pin ID 放 title。实际产品 Netlist Scene 不变，输入、坐标、metrics 均不变。
  更新的 Scene 不变性测试通过，重跑 `q02_synthetic_neutral_20261012` 仍 11/11 零硬违规并冻结成功。
- 已以 1280×900、两侧共用 viewBox/100% 检查 11 图并保存截图，未识别到明显机制结构退步；
  十图逻辑长度与同次 ELK 相同，密集端口 ELK/候选为 878.4/745.6、物理交叉均 18。
  这是开发者机制检查，不是产品 UI 或用户视觉接受。截图首次加载未完成的半图已重新采集，不作证。
- 本地/服务器算法一致；初始差异仅 README、Java harness 和 run_oracle.sh，已同步到新快照。
  Q02 neutral 前后 hash 清单包含测试/参考输入；后来新增一项对照 harness 测试单独标明，不混作同次运行。
- Q01 的工具与 Q02 输入准备有重叠：冻结协议先落盘，但正式收尾记录在对照后补齐，明确该偏差，
  不伪造 Q01 已于对照前收尾。后续工作包先完成状态更新再进入下一阶段。
- Q02 固定 mapped 小/中/大三项正在同一新快照运行；新增 provider 输入 before/after digest 及
  两侧 digest 相等检查，整个 run 前后源码哈希也要相等。原 dp020 worker 与正式 46/47 状态不变。
- 完成三项 mapped 冻结对照，候选均零硬违规；small 整体、medium/large 预登记 canonical 节点局部已审查。
  dp002 总长度/交叉降低，但最大折点 ELK/候选 22/50；126 条边折点更多，不能以平均改善掩盖。
- Q01 收尾 completed，Q02 仍 in_progress；Q03 开始处理 dp002 reset 同边 8/50 与 SOP015 P3 排序分歧。
  反例、输入 hash、P4 四候选和已否定源码假设记录到 `elk_quality_divergences_20261012.md`。
  P4 已分出 20 个 dummy 高度、P5 沿用，尚不足以证明 BK 实现 bug；未修改生产代码。
- 下一操作事前登记：捕获 dp002 实际 provider 输入（保留数组顺序），扩展 pinned Java importer 的可选
  auxiliary 输入入口，运行同输入全相位 oracle。大型输出留服务器；不做 CPU profiling/benchmark。
  既有六个耐久 oracle 不覆盖，新的 large 辅助证据不冒充原 manifest 已完成验收。
- 实际 dp002 捕获首次拒绝 hub-in：真实 ELK DTO 有 node endpoint 而不只有固定端口，旧 Focused importer
  从未覆盖这个边界。保留失败，研究 serializer/importer 增加原样 node endpoint，不制造固定 hub ports。
  两 provider 的 display 输入 hash 相同不证明内部端口建模相同；需另列 P0 适配差异再解释下游。
- Capture 单测 2/2、实际 dp002 输入导出完成，717 nodes/1393 edges，display hash 与既有比较完全相同。
  新完整单元复核 724/724。Oracle 初次 runner 失败于未追踪 `harness/inputs` 路径；改为读取仓库耐久 TSV，
  standalone harness 通过显式环境变量指向输入。保留失败日志，新 oracle attempt 另目录重新冻结。
- Oracle attempt02 成功，source/input/tool 前后 hash 一致，辅助 dp002 全相位 JSON 265 MB 留服务器；
  捕获身份、显式端口几何、隐式 node endpoint owner、每个 processor 节点/边/port/lineage 验证通过。
  继续对照同 display input 的候选 P0/P1/P2 摘要，不把 Java oracle 与 vendored 最终几何混为一次指标。
- Q02 下一操作：在服务器对完整 SVG 以公共 viewBox/800×700 导出整体概览，保持全部节点/线/标签；
  概览无法读细节，必须与局部一起审查。服务器无静态 SVG rasterizer，拟在新实验隔离目录安装
  CairoSVG，仅用于研究产物，不增加产品依赖；只回传小 PNG，原大型 SVG/graph 留服务器。
- 同源 phase 对照已取得：P1 方向全部一致，P2 objective 12913/12913、65/65 层且候选 optimal；26 个 rank
  tie 不同。Upstream reset 也是 59 个 dummy，但 P4/P5 全在一个高度，候选为 20 个。
  P0 还包含 ELK 1×1 ports／候选 point anchors、bubble endpoint 和 388 个隐式 hub ports 的适配差异；
  因此不能直接把不同图的 BK 数值差当 bug。下一步用原 upstream pre-P4 图隔离四个 BK core 候选。
- 排除“合并后 logical parallel edges 应在 BK 去重”猜测：upstream HyperedgeDummyMerger 原样迁移所有边，
  NeighborhoodInformation 按全部非 in-layer edges 建邻居列表，并未去重。该猜测没有生产实现。
- Raw pre-P4 probe 揭示独立 D03：所有 root/align/sink/innerShift/blockSize/shift 相同，RIGHTUP y 有 4858
  差异，高度 46388.5/44753；单变量 clockwise incident-order 研究实验使四候选所有字段/高度完全匹配。
  ThresholdStrategy.pickEdge 首个边来自 node-port iteration，候选此前来自全局 edge array，源码与反证闭合。
- Q04 本次准入仅 D03：BK neighborhood 按 owned P3 port order、同 port canonical edge tie 组织 incident。
  新四节点固定-block 测试给出 c threshold 45（错误全局顺序是 30），包含输入不变及 node/edge/port 排列。
  待跑 focused/reference、确定性/fixture、完整单元及固定 47-case 原 45 秒 strict worker；benchmark 因性能暂停
  未运行，该验证继续列为未完成。D01 50 折点和用户视觉接受仍未关闭；不切换 provider。
- Q02 服务器 CairoSVG 初次整体 PNG 在浏览器呈现近乎空白，未作为通过证据：它不解析导出 CSS 的
  `var(--wire)`，丢失了线条颜色。仅在研究投影工具的 `<style>` 内解析其原有 root 变量，不修改网表文本、
  坐标、线宽或标签。旧错误截图保留为 QA 失败；修正工具先在忽略实验目录运行，避免修改在跑的 Q04 冻结快照。
- Q04 correctness 完成：focused/reference/determinism/fixtures 11/11，实际 upstream pre-P4 四候选全部字段/高度
  完全匹配（production 默认，无研究 override），`npm test` 727/727。固定 47 full-node 原 45 秒 strict
  worker 46/47；dp020 45066 ms timeout，完成项零硬违规。运行前后 477 文件清单完全相同，runtime hash
  `404874badfee3691412d407fc71ea1d4be297664814b6e6d8fc6f9887041633c`；性能与 benchmark 继续暂停。
- 修复后新冻结 11 synthetic + 6 产品对照候选均零硬违规，D01 仍 reset 同边 8/50、126 条折点更多。
  SOP015 长度/交叉不变；dp002 总逻辑长度仅减 230，不能称长 fanout 质量修复完成。
- 质量报告 `elk_quality_bk_port_order_20261012.md` 已落盘，计划/分歧卡同步真实阶段。Q02 大图公共概览缩小
  后细节仍不可读，只能作形状定位，不能以概览与一个局部窗口替代完整分支审查或用户接受。
  后续入口为固定 P0/P2/port geometry，隔离 P3 order 对长 dummy chain 的影响，不继续盲调 BK。
- 收尾研究审计发现 CLI 文件差分只遍历 left，未列 added paths；改为双向 union，独立 fileSetEqual 字段，
  加新增/删除/修改对称单测。Frozen runners 本来就直接比较整个 fileSetDigest（含新增），此前冻结证据不失效。
  新研究-only 变更与 QA CSS 兼容修正不混入原 477 文件 run；最终完整单元另次复核，算法 runtime hash 不变。
- 最终独立 `q04_final_unit` 478 文件冻结前后完全相同，`npm test` 728/728；生产 runtime hash 与正式
  Q04 mapped run 相同。文档相对引用核对通过、tracked `git diff --check` 通过；未 stage/commit/push。
  本轮 D03 功能修复与验证完成，项目并未完成；Q02/Q03 及质量总收口继续，性能/切换/发布阻塞保留。

### 2026-10-12 — ELK-Q03-D01-P3 开始

- 用户继续开发；保持性能暂停、dp020 45 秒失败、未切换/删除/发布。已检查 dirty 状态并保留无关改动。
- 计划：研究-only importer 将 upstream pre-P3 normal/dummy 语义身份与候选 proper graph 对齐，固定精确
  ranks、ports 和 initial layer order；先验证 raw retained P3 counter，再单独运行候选 P3→merge→P4。
- 可证伪假设 H05：相同 proper input 下 P3 的选择会使长链更碎；若 upstream order 与候选 order 后 BK
  仍同样碎，则转查 geometry/merge。原始 265 MB oracle 和新大产物留 mfs-remote，不做 CPU profiling。
- 准入条件：六个既有 oracle 的 importer 映射、lineage、crossing、输入不变及完整相位路径测试先通过；
  真实 dp002 只作固定输入质量实验，不添加特例或修改生产排序。在 owning phase 证明偏差前不实施修复。
- Exact importer 的六个 oracle 全部通过；另加原始 mutable anchor/margin 未被 freeze 的断言。
  实际 dp002 frozen experiment 的 retained P3 counter 为 46821，与 upstream 完全相同。
  在相同 upstream pre-P3 输入上，候选 selected 及全部 7 attempts 的 reset 链均只有 1 个高度/root；
  原产品 20 个高度并未复现。H05“排序实现单独造成原退步”不成立，不能因此修改 P3 常数或挑候选。
- 下一单变量：冻结实际 P1/ranks/perturbation key，仅将 portless-node virtual source 从共享 role port
  改为每 logical endpoint 独立 port（仍同坐标/point anchor）。这对应 upstream importer 的隐式端口身份，
  而不是性能优化。先研究-only 对照 exact original 模型，再比 alias 拆分；不修改生产适配器。
- H06 冻结实验精确复现 shared-role tracked P3（差异 0）、59 dummy/20 高度；仅拆 implicit source 身份
  后四个 BK 候选均 1 高度/root。输入几何、实际 P1/ranks/seed 不变，variant digest 分别如实记录。
  源码 importer 1140/1156 逐边 createPort、1163–1167 按实际 port 标记 hyperedge，证明 adapter/P0 ownership。
- Q04-D01 计划与试验开始：只修隐式 endpoint identity，稳定 node/role/edge ID；显式 pin 继续共享，孤立
  portless node 不造无用 port。新增 adapter P0/端点/输入不变/排列测试，既有 package API/schema 不变。
  完整 P5、同源质量与 47 worker 尚未验证；若失败保留反证，不降低门禁。性能/benchmark 继续暂停。
- Q04-D01 首批 20 focused/reference/determinism/fixture 测试为 19/20。隐式端口 owning-boundary 2/2、
  硬几何、相位参考与排列均通过；EQ1471 fragmentation 15 > 同次 ELK 13（原候选 12），软门禁失败。
  不放宽测试，不切换。继续一次完整产品对照核对实际 D01 收益和回归范围，再决定是否回退试验。
  命令收尾的 shell status 转义错误另行记录；测试日志明确断言失败，不能用 wrapper 状态掩盖。
- 完整六产品候选硬违规零；dp002 同条 reset 50→4、比参考折点更多的边 126→2，但总逻辑线长
  8712479→17794442.392，EQ1471 fragmentation 12→15（ELK 13）。484 文件试验前后冻结一致。
  不接纳局部换全局的回归：回退本次 adapter/README/契约说明与仅新增的生产测试，试验源码/测试
  留远端 run 可恢复；研究-only importer/alias 工具及两项回归保留。失败方案报告已落盘。
  失败候选未进入 full unit/11 synthetic/47 worker，不以局部硬通过宣称全图通过。性能仍暂停。
- 下一独立 Q03 检查：现有契约要求 displayName 不参与排序 tie，但 P3 用包含 displayName 的完整 P0
  digest 初始化 perturbation。先固定六个既有 oracle 的全部 IDs/测量/端口/边/policy，仅替换显示名，
  记录 P1/ranks/P3 首次差异，禁止挑 seed 或混入 implicit port 试验。新增研究-only 最小可复现探针。
- D04 独立探针已证明：non-display P0 digest、P1 与 ranks 完全相同，仅 displayName 变化就使 smoke
  layers 0/1/2 与 SOP015 layer 3 的 P3 order 改变；crossing scalar 相同不能掩盖顺序变化。专用研究
  测试 1/1（六 oracle、排列、输入不变）通过。Source 明确 P3 错把完整 metadata digest 用作 seed。
  新缺陷卡与独立版本化 key 修复入口已登记，不混入失败隐式适配试验。
- 回退 adapter 的 SHA-256 精确恢复 `16d9a3472e529437979e7cd7fc00e5576f65db19d9a403b2c898c5540e7c8121`，
  README/契约也与基线逐字节相同。只保留研究与证据变更；开始独立冻结完整 unit/既有 focused 复核。
- 回退后 `q03_p3_final` 485 文件 before/after 相同，runtime hash 恢复 Q04-D03 的 `404874…`；
  npm test 731/731，focused/reference/fixture/三个研究探针 21/21。此前 46/47 是相同 runtime 的既有
  47-worker run，不伪称本 run 重跑；命令输出目录竞态已修正，未改变测试断言。
- Q04-D04 独立准入与计划：contract 1.2.0/package 0.3.0 增加 P0 orderingDigest；hash 固定 IDs、测量、
  端口、边、physical nets 与 normalized policy，排除 displayName/contract metadata。完整 inputDigest
  仍记录全部输入及新契约。P3 只消费 orderingDigest + 原 randomSeed，无 seed 搜索或常数调整。
  所有相位/complete 保留该字段，研究 ablation 的冻结 seed 改为明确 override orderingDigest。
  先 rename/排列/package 与既有 focused/reference；失败不准入后续全图，不与 H06 混合。
- Q04-D04 24 项为 23/24；名称隔离/P3 reference/完整 package geometry 均通过，六 probe 的 changedLayers
  全空，但 EQ1471 再次 fragmentation 15>13。未换 key/seed 凑分，486 文件 frozen 前后一致。
  独立失败报告与 before_source/trial_source 留存后精确回退版本/源码/契约，D04 仍打开。
- 下一 Q03-EQ1471：捕获实际同源 provider input 与 pinned upstream 完整 phase schedule，分离其
  P0/ranks/ports/P3/merge/BK 差异。输入/上游/浏览器 reference 分开标注；正常质量 oracle 放服务器。
- actual EQ1471 捕获 787 nodes/1085 edges，provider hash `e22a133d…`、TSV hash `550d85d6…`；
  pinned upstream 完整 harness JUnit 6/6，oracle hash `57fed052…`。身份/测量/lineage validation 通过。
  初次 phase CLI 实际只循环六内置 oracle、忽略文件参数；其 JSONL 导致 summary parse 失败。
  已明确隔离为 six_default_comparison，不冒充 EQ 对照。先闭合捕获 freeze，再补显式 file CLI 与
  missing-file 不 fallback 单测；新的比较 run 独立冻结，不能混入前一快照。
- 显式 CLI 单测 1/1（单文件只一项、无参数保留六项、missing file 明确失败）通过；attempt02 使用实际
  EQ oracle，完整 unit 另次启动。上游 capture attempt01 的 485 文件 before/after 完全相同。
  下一只用于机制观察的 tracked edge 按 upstream working rank span 最大、canonical ID tie 选取，
  比较 same-pre-P3 counter/ordering 与 merge/BK。该单链不代表 EQ1471 fragmentation 或用户视觉接受。
- actual EQ imported 模型 P1/ranks 差异零，objective 3144、12 layers；firstDifference P3（42746 vs39860）。
  Exact upstream pre-P3 counter 精确重现39860，候选 selected 40215；8-dummy 最长链在全部 attempts
  同高/root，不以此证明所有分支好看。未把 combined initialization 差异强行归因给某一个字段。
- Same-pre-P4 2846/3144 四候选 root/align/sink/innerShift/blockSize/shift 与 height 均匹配；LEFTDOWN
  1 y 差108、LEFTUP 2 y 差126，均外部 salt_q 输出，明确 matches:false。现有 portRecord 已排序 incidence
  IDs 为集合，不能反推出 actual first-edge tie；下一步需要 threshold/deferred 直接事件，而不是猜常数。
- 最终 `q03_eq1471_attempt02` 486 文件冻结一致，npm test 732/732；生产 runtime 精确回到原 `404874…`。
  质量报告、两个失败试验报告与计划同步。未重新运行 47 worker，既有相同 runtime 的 46/47 仍保持；
  benchmark、性能、UI 切换、旧代码删除和发布继续暂停。未 stage/commit/push。

### 2026-10-12 17:56（Asia/Shanghai）— ELK-Q03-EQ1471-BK 开始

- 用户继续；已查 dirty 状态并复读项目/skill 约束。性能与 benchmark 仍暂停，不切换、删旧或发布。
- 计划：审查 pinned ThresholdStrategy/BKCompactor 的完整调用流程，研究-only 直接记录 pick/threshold/
  deferred/move 事件；新增事件只观察现有操作，不增加随机调用、不排序或改字段。Java oracle 与候选
  同 pre-P4 输入对照，先去新增事件验证旧全部快照不变，再追三节点首次差异。
- H08：端口内消费顺序或 deferred straightening 状态与源不同；可证伪条件为两边选边/状态相同但 y
  仍不同，则继续查空间/queue，不给生产加特例。若是已声明 stable tie 适配，不伪判成源码 bug。
- 所有 Java 构建、完整 oracle 与新大日志在 mfs-remote；当前 runtime 基线 `404874…`，contract 1.1.0/
  package 0.2.0。原 732 unit/46-of-47 worker 证据不伪称本轮已重跑。
- 完整 ThresholdStrategy 与 BKCompactor 调用路径发现具体差异：ELK 的 calculateThreshold 位于存在
  同层 neighbor 的分支内，候选无条件调用（包括层边界）。源 pick 的重复 su 检查确实只看 free block，
  不能把它误修成检查 other block。先研究-only 单变量 guard，保持每个选边/queue/空间公式不变，
  并记录调用/deferred/move 事件；六个耐久 oracle 的原算法副本必须与生产原核逐字段相等。
- 更正上一条 provisional 判定：完整 placeBlock 尾部存在 else，同样调用 calculateThreshold；H08 的
  boundary guard 子假设被源码否定，未运行且不进入生产。撤销该 guard，探针仅为原算法加只读事件。
  下一步用独立 traceVersion 1.0.0 sidecar 保存 Java 决策，不改 schema 1.1.0 的 phase payload；
  新 harness 1.5.0 去除版本 provenance 后应与原全部快照相同，观察不可改变任何几何/随机决策。
- 候选机械 observer 的六 oracle 四候选与原核逐字段一致，两个 focused 研究测试 2/2；488 文件冻结，
  runtime 仍 `404874…`。开始新的 Java sidecar run；原 schema 与所有旧相位字段保持不变。
- Java 1.5.0 JUnit 6/6；十个图（含 actual EQ 与三个 self-loop aux）的全部旧记录去 harness provenance
  后逐值一致。EQ sidecar 17369 事件，候选同 pre-P4 393 deferred、48 boundary calls；原三处差异保留。
  现在新增独立事件归一化/比较：索引和 owned-port ordinal 必须解析到同一个 pre-P4；只有 coordinate
  字段允许既有 1e-7 容差，ID/order/flags 精确比较。缺记录/未知 index 不 fallback，产物独立冻结。
- attempt02 比较器单测 2/2。RIGHTDOWN 4525、RIGHTUP 4455 个事件全部匹配；LEFTDOWN 首次在 `_1291_`
  同一 Z port 选择 dummy vs Focused output，LEFTUP 在 `_2529_` 同一 Q port 选择 cell vs Focused output。
  两边 threshold/deferred/finish/bound-pick 数量相同，后续 move/retry 不同，不能先改空间公式。
  下一可证伪单变量：研究-only 按 recorded pick 在同 owned port 内重新排列，不跨 P3 port order、不绕过
  used/finished/onlyDummies 等 eligibility；若事件及三处 y 全恢复，归为已声明 canonical-ID tie 适配，
  不复制上游 allocation order 进入生产。输入、原算法和源码 unchanged；回放不进入产品。
- 因果回放成功：只在同 owned port 内提升 recorded edge（不跨 clockwise order、不绕过原 eligibility），
  四候选全部七字段/height/feasible 与上游匹配，17369 事件完整匹配，三处 y 差异归零。回放单测与原观察/
  比较四项 4/4，通过；conflicting choice 明确拒绝，不搜索其他规则或 seed。
- H08 收口为已声明 stable within-port canonical-ID tie 与上游消费顺序的差异；不是空间公式、队列或
  边界 threshold 缺项。保持生产 tie 不变，不能把回放成功冒充当前算法逐坐标相等。开始完整 npm test。
- attempt03 npm test 736/736。收尾审计发现“双方都空”可能被一般比较器误判匹配，补四候选全部 root
  finish 恰好一次的覆盖检查与空/partial trace 拒绝测试；这是研究证据完整性修正，不是生产算法变更。
  最终独立复核另次冻结，避免把此新增检查倒填到原回放快照。
- `q03_bk_events_final` 五项 focused 研究测试 5/5、完整 npm test 737/737；492 文件 before/after 完全一致，
  runtime `404874…`。四候选覆盖检查通过后回放再次全部字段/17369事件匹配。已更新实验报告/计划，
  本项 BK 归因 completed，Q03-EQ1471 的 P3 initialization 单变量保持下一入口，质量总收口未完成。
- 本轮没有生产算法改动，没有 fresh mapped worker/benchmark；相同 runtime 的既有46/47 与dp020
  原45秒timeout仍保留，性能/切换/删旧/发布阻塞不变。Git dirty 无关项保留，diff/check与文档链接核对通过。
  最后 README 的工具用法说明单列文档变更，不倒填到已冻结测试 run；未 stage/commit/push。
# 2026-10-12 ELK-Q03-EQ1471-P3 — 初始化消融开始

- 执行前：沿用计划中的固定 ranks/随机键，新增 research-only 八种固定组合（层顺序、端口顺序、几何）；先验证完整观察组合恢复原输入、身份与输入不变性，再运行实际 EQ1471。
- 生产源码不改，失败 D01/D04 不恢复；性能和 benchmark 继续暂停。使用 project-lifecycle 的受控实验记录与 linux-ssh-workspace 的远端测试流程。
- 增量结果：六 oracle 身份/完整观察输入边界测试通过；实际八组结果见 `docs/experiments/elk_quality_p3_initialization_20261012.md`。端口组交叉达到39860但11层完整顺序仍不同，禁止将标量相同当作ELK整体达标。初次 npm test738/738，runner增强期间执行，另做独立冻结复测。
- 收尾：独立冻结495文件前后一致，npm test738/738、runtime404874不变；初始化消融子项完成，排序语义与整体质量仍开放。远端无rg，源码核对改用sed。下一步正常端口/dummy顺序分离，不进入生产修复。
- 后续执行前：增补固定normal/dummy两个portScope，仅运行mask2/3四个预定义控制；对应测试保证非目标类别ports完全不变。完整读取NodeRelative/LayerTotal distributor，当前平面WEST/EAST排名公式未见新增缺项，不推断生产修复。
- 实测：normal-only完整复现all-port两组；dummy-only完整复现canonical/layer两组，作用来自普通端口。类别不变性测试六oracle通过。追加冻结复测进行中，无运行时修改，下一步审查普通端口约束与几何同位tie。
- 后续收尾：独立scope冻结495文件一致，738/738。普通节点差异仅hub:clk:1，139个同位EAST端口；完整PortListSorter证明source同位比较返回0保留创建顺序，而P0canonical-ID tie合法。拒绝复制创建順序/自然数字后缀特例/种子搜索。工具追加provenance与自动冻结后再复跑；生产404874仍不变，P3过程与产品质量依然开放。
- 最终增强runner复跑完成：`dc_runs/q03_p3_initialization_provenance`12组恢复，输入摘要/完整顺序见report，前后文件集与runtime相同，无仍运行测试进程。进入下一项只读BarycenterHeuristic完整调用核对，尚无新修复结论。
# 2026-10-12 ELK-Q03-P3-WORKING — 执行前

- 完整读取pinned LayerSweepCrossingMinimizer全部740行及Barycenter调用尾部。观察：non-improving sweep返回旧score、currentNodeOrder仍是刚结束工作顺序；SweepCopy仅保存currentlyBest/best，最终transfer才恢复。候选在失败sweep及attempt尾各有一次retained恢复。
- 计划：research-only机械移除两处恢复，固定所有其他逻辑及随机键；六oracle与实际EQ隔离对照，先记录可复现最小反例；若无准入证据不修改生产版本。性能仍暂停。
- 隔离结果：EQ1471 exact pre-P3 40215→39885，上游39860；五个小oracle保持0，SOP015 exact pre-P3 5→6。非全面改善。新增attempt-start只读见证，机械baseline应与原算法一致；研究provider通过dataURL替换own P3 import，不改src，不切UI、不混D01/D04。先三个Focused产品门禁，不通过就拒绝后续准入。
- 三Focused产品实测全部hard0；SOP015/clk完整指标不变。EQ1471 logical crosses39406→35852，但physical1797→1889、length4628808.6→4836314.6、fragment12→13（同次ELK13）。门禁允许继续取证，不意味着接纳；下一步固定三个mapped规模与11synthetic对照，新增研究provider排列/immutable验证。生产仍不变。
- 完整收尾：三mapped hard0，dp线长/交叉改善但maxBends50→52、reset50→42；11可绘制synthetic全指标不变hard0。独立499文件冻结、unit740/740，runtime404874不变。computer-use本地GUI例外，同尺度整体+1471/1465两锚截图保留；trial分支相对垂直距离增大，无可读性改善证据，暂不准入生产。报告 `docs/experiments/elk_quality_p3_working_order_20261012.md`。仅研究工具/测试/docs变更，无stage/commit、无运行中的远端测试；本地5192只读viewer服务session4961保留供审阅。性能/47worker原失败不变。
# 2026-10-12 ELK-Q03-MERGE — 执行前

- 完整读取pinned HyperedgeDummyMerger。否定初始怀疑：无label场景source也按跨dummy端口的连接分量识别hyperedge，不只是同原source/target；不能把DSU改成endpoint-only。
- 计划：固定upstream完整P3顺序，比较后继merge的semantic node/port/edge/lineage结果。若一致则排除此ownership边界，不做生产改动；先六durable oracle，再actual EQ1471/dp002。性能继续暂停，使用远端研究工作区。
- 首次测试失败是chain/diamond/reconvergent根本未调度merger，探针正确拒绝缺边界。修正测试口径为三scheduled精确对照、三absent显式拒绝，不制造快照。actualEQ independently matches=true、merged0，源码初始endpoint-only猜测被完整DFS明确否定。
- merge增量收尾：三scheduled durable匹配、三absent拒绝；actualEQ merged0全匹配，actualdp merged886全匹配。无需改生产merge。新增研究工具尚待全unit冻结。

# 2026-10-12 ELK-Q03-D01-KEY — 执行前

- 假设：D01端口身份试验的软退步可能由P3随机键改变而非端口拓扑本身造成。已有固定ranks/key隔离只证明长链同高，没有最终P5产品证据。
- 计划：复用原失败trial精确身份公式；research-only对照natural key与同一baseline组件P0 key。固定key仅用于因果隔离，绝不生产采用旧digest或掩盖provenance。各组件必须按相同真实node集合匹配，缺失时拒绝。先真实Focused EQ1471/SOP015与dp002对照，保留完整graph/质量/归因，不混working-order或D04试验。
- 收尾：natural精确恢复原失败D01；frozen EQ碎片14仍>13、线长8445691.694更长，dp线长16256776.392但max18，reset两组4。key-only解释否定，不准入固定旧key。三例两组hard0。独立504文件冻结、743/743 unit，runtime404874不变，完整证据在alias-key报告。Merge同时closed diagnostic（EQ0/dp886全semantic匹配）。无生产改动、无远端运行测试进程。
# 2026-10-12 ELK-Q03-P3-RANDOM — 执行前

- 完整GraphInfoHolder/ISweepPortDistributor与此前LayerSweep证据：graph创建时一次选模型；保存random.nextLong作attempt reset seed；方向nextBoolean、首层nextDouble、扰动/unknown nextFloat。当前topology-digest LCG+attempt交替模型属于独立adaptation，且metadata影响seed造成D04。
- 预定四组：当前、仅source随机源、仅graph-owned source模型、两者combined。仅combined为后续候选，单因素不可挑选部署；固定原显式seed，不hash/seed搜索，不叠加working-order/implicit端口。使用真实java.util.Random独立向量校验类型/位序。canonical P1不消费上游随机tie，因此不声称完整ELK轨迹exact；此试验是source ownership策略及D04无metadata消费验证。
- 随机向量增量：JDK17 source-file执行random_vectors.java与own SourceRandom全部四组mixed call完全一致，signed derived seed -4964420948893066024、graph model layer_total；浮点nextFloat显式widen到double记录。耐久单测固化向量，另验证baseline包装exact、combined rename/permutation/P3完整事件一致与graph-owned模型，不声称P5/质量已过。
- 结果：三Focused各组hard0；combined SOP线长18214.167/cross4，但EQ碎片14>13；rng/model单因素也14，不能挑组部署。预定combined在先决门禁失败，未运行mapped/17/47，不恢复其它trial。独立509文件前后一致、745/745 unit，生产runtime404874未变。下一只读入口InLayerConstraintProcessor及前后顺序/内部状态，禁止继续试备用seed。
- 收尾：完整InLayerConstraintProcessor仅TOP/BOTTOM；actualEQ/dp前后changedLayers均0，否定漏后处理解释。random ownership报告完整，预定trial失败、无生产改动与后台远端测试。新增范围决策QP02：若继续研究P3拓扑分组/连续性软目标，需要先确认超出当前相位复刻策略的契约扩展；尚未开始实现、不默认授权。stage/commit均未做，未改历史46/47/性能暂停。
# 2026-10-12 ELK-C01-01 — 执行前

- 用户要求先列举问题和解决方案再持续开发；已在对话列明D01/C01/D04/D02/验收/性能/交付，落盘 `docs/plans/elk_quality_issues_and_solutions.md`。使用project-lifecycle维护计划/记录、netlist-schematic保持边界、linux-ssh-workspace远端测试。
- 接续开发P3连续性研究，不默认恢复性能或改生产契约。第一步generic ordered-group评分（不读parser/query/坐标），在研究适配边界由已有派生graph的拓扑分解提供显式memberships；实际P3与最终y序分别评分，若代理不一致先解释、不写候选策略。完整源码输入可审计，生产runtime不变。
- 初测2/2反例通过；实际SOP P3/final同rank均1、visual0，EQ同rank均13、visual12。P4/P5没有改变同rank成员顺序；视觉列分区与rank不同。原rank代理不能直接等同现有门禁，暂停候选策略，核对P5已知x对齐/尺寸边界，建立无未来坐标读取的视觉子列代理。run `dc_runs/c01_order_groups_proxy`，前后文件集一致。
- C01-01代理证据：以P3测量、已知port incidence与port-margin预测local alignment，不读y/最终layer x/slot。限制self-loop margin需显式forecast、跨rank spacing须大于视觉tolerance，未支持时拒绝。SOP预测0/实际0、EQ预测12/实际12，同rank所有成员相对x误差0。3/3反例/排列/输入不变性测试通过。run `dc_runs/c01_order_group_bands`冻结一致；未来生产需共享P5测量边界，不能私有复制公式。

# 2026-10-12 ELK-C01-02 — 执行前

- C01-01代理在既定两Focused可解释，开始research-only固定三候选：原P3、band-first、band-center。仅交换同视觉子列group成员的原排序槽位，非成员/端口/rank不变。候选必须满足显式orderConstraints且crossings<=原selected；在准入集合按fragment/extraIntervals/crossings/稳定序列评分。无图规模相关retry、无坐标树packing、不改seed。
- hints由public派生graph topology分解提供，研究module显式携带到P3，不让包读query/IR私有状态。先unit/实际SOP/EQ/clk完整P5。后续生产契约/共享测量重构及D01/D04试验在独立准入之后，不暗中混变量。
- 固定三候选实测：SOP三者cross5/fragment0；EQ original2359/fragment12，band-first2725/0、band-center2784/0。后两者因cross预算拒绝，最终三Focused完整指标不变、hard0。不能报优化成功。独立517文件冻结、750/750 unit；随后仅增强候选顺序取证，`c01_group_candidate_evidence`再次冻结通过。

# 2026-10-13 ELK-C01-02-SWEEP — 执行前

- 后排序聚块缺少邻层响应，前轮反证支持新增一个预定义全sweep候选，不放宽cross预算。分组单位weighted barycenter按当前degree/value合并，仅在同预测子列的成员槽位排序；每层和初始层均参与，邻层按既有port ranks自然响应。端口、rank、RNG、七次预算、strict-decrease终止和约束resolver不变。
- 固定四候选（原三+group-sweep），单位组定义仅由显式memberships/bands产生。group-sweep只在cross<=原selected且constraints合法后进入原评分tuple；全部完整P5门禁仍保留。单测覆盖degree权重、非成员槽位、排列与缺state拒绝。无坐标后处理、无source实例名规则。
- 实测group-sweep EQ proper cross2011<=2359、final fragment0（旧12/同次ELK13）、final logicalcross35653（旧39406）、physical1600（旧1797），logical length5177808.6（旧4628808.6，+11.9%，仍低于ELK6194000.043）。SOP/clk完整指标不变，三Focused hard0，代理offset误差0。fresh baseline生成并与旧ELK/native SVG SHA完全一致。独立519文件冻结、752/752 unit，production404874不变；shadow模式/hint/compiled-index digest另记，不能说生产已改。

# 2026-10-13 ELK-C01-03-FACTOR — 执行前

- 新P3策略已在原预算下实际关闭当前EQ连续性反例，开始research-only验证是否允许D01/D04正确语义一起准入。预登记2³完整因子：groups、结构key、隐式port，8组；key定义严格沿用此前唯一D04定义（canonical nodes去displayName、edges/selfLoops/nets/options），不搜索替代hash/seed。生产契约暂不改。
- 每组固定SOP/EQ/whole dp002；groups仅explicit Focused拓扑hints，whole无hint保持基础排序，不把Focused通过当whole改善。solo key/ports应恢复既有失败证据；组合仅比较效果，不绕过EQ13/硬校验/线长与视觉代价。先研究key与部件输入不变性测试，再8组完整P5。全部大产物远端。

# 2026-11-10 LIB-R01 / LIB-R02 — 执行前与工作区准备

- 用户要求新建 lib 库读取开发分支并先调研；按仓库语境解释为标准单元 Liberty `.lib`。本轮仅做调研和阶段路线，不实施解析器或 STA。
- 使用 `project-lifecycle` 与项目 `netlist-schematic` 约束；沿用现有目录和阶段 5 文档，不重构仓库。
- 起点：`master`，HEAD `a8a1a0e`。既有改动：`.vscode/settings.json`、`AGENTS.md`；既有未跟踪内容：`.workbuddy/`、`docs/code_review_2026_11_07_followup.md`、`tools/debug_flex.mjs`、`tools/debug_sop015.mjs`。全部保留，不纳入本轮变更。
- 已创建并切换 `codex/liberty-reader`；普通沙箱写 `.git` 受限后，经授权范围内的执行升级完成。未提交、未推送。
- 调研计划：核查 Yosys / OpenSTA 与独立解析库的上游代码、版本和许可证；核查 Synopsys / Cadence 的公开功能边界；筛选公开标准单元测试库；结合当前推断与配置代码给出分阶段路线。
- 执行边界：只进行网页、源码与文档轻量检查；本轮不下载大型库、不安装依赖、不运行重型构建或基准。实现阶段的测试与大文件实验放在 `mfs-remote`。

# 2026-11-10 LIB-R02 / LIB-R03 / LIB-R04 — 调研收尾

- 已分别落盘开源实现/测试库调研与格式/工业实践调研，并扩展阶段 5 计划。核查 Yosys、OpenSTA、OpenTimer 的相关源码，liberty-db、Python/Rust 独立库的清单/接口/许可；记录固定提交或发布版本。商业工具只依据 Synopsys/Cadence 官方公开资料和厂商培训，未审计非公开实现。
- 选型建议：原生 JS 结构 reader 选择性保留接口，独立 Library IR；外部解析器用于开发期差分；Rust/WASM 是实测后备选。上游“完整覆盖/高性能”声明未当作本项目验证结果。
- 现有接入风险：普通图与层次连接分别调用推断，层次模板仅按 document 缓存；需要共享语义入口和 library revision。保留真实模块身份与人工覆盖优先级，不把 Liberty 导入为 user-config。
- 公开语料筛选 Nangate45、SKY130 HD、IHP SG13G2；记录版本、实际路径、许可入口与获取形态。SKY130 为 `.lib.json`，需生成文本 `.lib` 后才可用于 reader 验收；本轮没有下载完整 PDK 或导入第三方 fixture。
- 验证：本地轻量 `npm run test:docs -- docs/research/liberty_open_source_and_fixtures.md docs/research/liberty_format_and_industry.md docs/STAGE_5_PLAN.md` 通过，相对链接 checked=15、missing=0；外部链接/锚点不属于该检查器范围。`git diff --check` 通过。
- 范围说明：仅文档与 Git 分支变化，未运行 `npm test`、mapped cases 或 benchmark，也未声称运行时代码有新能力。没有重型本地计算；没有 stage、commit 或 push。既有未提交改动原样保留。
- 下一步：开发从 L0 冻结语义/诊断契约和远端无库基线开始，再以 L1 最小 reader 与差分语料验证假设。本轮调研完成，L0–L5 实现均未开始。

# 2026-11-10 LIB-I0 — 实施启动

- 用户已要求详细计划并据此编码测试；执行细节写入 `docs/plans/liberty_reader_implementation.md`，覆盖 reader、共享语义、导入 UI、公开库与产品回归。
- 已确认 SSH 和 Node v24.16.0；既有远端同名目录含旧研究文件而非 Git 仓库，创建隔离子目录 `liberty_reader_20261110`，不覆盖旧内容。
- 先传输 HEAD 基线并运行测试，随后同步本轮文件；新功能状态通过窄查询/命令注入，不扩大 legacy state。运行时无新增外部依赖。

# 2026-11-10 LIB-I0–I4 — 基线与首轮实现

- HEAD 远端原始基线 913/913 单测通过，架构 236 模块/566 依赖、零违规。实现选择性 lexer/parser、冻结 Library IR、有界布尔分类、共享字段优先级与缓存身份；通过独立库服务和 UI 接入。
- 首轮核心 7/7 通过，完整回归 917/920：旧调用签名断言、测试桩未声明新只读服务、main 行数 533 超过新门限 530。保留门限，将快速导入元素映射也移到 UI 元素绑定边界；更新真实调用断言与测试桩。第二轮 920/920 通过。
- 浏览器实测选择文件、来源详情、损坏库保留、Compare 替换/卸载、混合文件拖放成功；16 MiB 输入扫描取消耗时 31.5ms，无 pageerror。后续增加缓存/优先级/恶意输入回归与更强流程断言。
- Nangate 首次下载在 45s 超时且文件不完整，未使用残片；重下载成功。原系统 liberty-parser 0.0.16 因缺 mpmath 无法导入，改用隔离 venv 固定安装 0.0.29，不改全局 Python 环境。所有依赖、完整语料、日志留在远端。
- 下一步 I5：真实 Nangate/IHP 两角字段差分、4/16/64 MiB 性能、mapped full-node、常规 benchmark、离线发布资源；I6 补齐文档与最终 diff。

# 2026-11-10 LIB-I5 — 真实库与产品验证

- 独立 liberty-parser 0.0.29 对照 Nangate45 typical、IHP typical/fast 共 303 cell、1111 pin 的名称、direction/function 字段，发现 internal 方向反例后修复，共同支持字段零差异；完整源、SHA、版本见验证报告。
- 4/16/64 MiB 被跳过 timing 表耗时 89.55/298.51/1174.96ms，IR 949/950/952 字节，64 MiB 未超过预设 15s。常规 1024/4096/8192 基准均 routed、硬违规 0。
- 最终候选隔离在远端 `liberty_reader_20261110/final`，926/926 单测通过；架构 247 模块/585 依赖、零违规。真实浏览器最终截图复验按钮取消 20.3ms、扫描取消 39.2ms，导入/Compare/卸载/失败保留/拖放成功，无页面错误。47 份 mapped 无库图与 HEAD 逐对象完全一致。
- 默认 Simple full-node mapped 存在失败（含超时）；启动原始 HEAD 的相同 47/45s/不折叠配置对照，已有失败复现，完整对照仍在执行。没有改变用例数、超时、路由预算或布局实现来绕过失败。
- Windows 构建使用本机 .NET Framework 专属能力，在本轮新建 dc_runs/liberty_release_check 内运行 release:windows -SkipTests；编译、启动/HTTP 冒烟、打包、Liberty 资源及原 ELK 许可证通过。已有 dist 发布物保留。

# 2026-11-10 LIB-I5 / LIB-I6 — 收尾

- 两组默认 Simple mapped 全量结束：当前与原始 HEAD 均 47 例、24 例失败、1688/120 违规，逐例 PASS/FAIL/TIMEOUT 完全一致；最大 layout 43395/44180ms、最大 heap 986/689MiB，保留原始数据，不宣称稳定性能改善。最终代码 47 份无库 full graph 逐对象差异 0，未扩大为既有布局问题修复。
- 最终候选 926/926 单测；额外资源上限、UTF-8 计数、诊断上限、XOR 优先级反例补测 12/12 通过；架构 247 模块/585 边、零越层/环/未解析依赖；浏览器实际 Cancel 20.3ms、扫描取消 39.2ms，无 pageerror。已检查新增面板和 NAND 画布截图。
- 使用说明、README、架构/交互契约、阶段 5、详细执行计划与验证报告同步；相对链接 45/45，通过 diff 空白检查。Liberty reader 首版按计划完成；默认 mapped 保留已确认的基线失败，启动器/gzip/完整 STA 仍不在首版范围。
- Windows 隔离验证包所有运行时源码与本地一致、ELK 许可证一致；最终 ZIP SHA-256 `1de365ed83d8cc2359427c8a64a9a3d179400fe035915c6624ef1822a503b792`。输出仅在 ignored dc_runs，不覆盖原有 dist、不发布。
- 分支 codex/liberty-reader；无暂存、提交或推送。任务开始前的 .vscode/settings.json、AGENTS.md、WorkBuddy、审查文档和两份调试脚本保留。本轮小型临时传输包已清理，远端语料/依赖/日志和对照快照保留以便复查。

# 2026-11-10 LIB-S01 — 重新综合验证启动

- 用户要求用对应库重新综合并测试成对输入。已检查工作区，保留本轮已有 Liberty 开发改动及用户原有未提交内容。
- 找到原 47 份 RTL（合计 110500 字节）及历史 Yosys 脚本，旧库路径 /home/wzh/software/OpenTimer/example/sizer/NangateOpenCellLibrary_typical.lib；checked-in 网表头标明 Yosys 0.53。默认 PATH 没有 yosys，但远端软件目录和 ORFS 安装内存在二进制，正在核对版本。
- 登记 LIB-S01–S04：固定两套库/版本与 RTL，先代表例，再全部 94 次 fresh mapping；用 Yosys JSON 作独立方向/连接 oracle，Python 布尔语义校验门分类，再做实际浏览器导入。原 47 fixtures 不覆盖，日志/大文件远端保留。

# 2026-11-10 LIB-S01 / LIB-S02 — 库身份与 pilot

- 使用与历史一致的 Yosys 0.53（53c22ab7c0ced80861c7536c5dae682c30fb5834）。重新从固定提交下载 Nangate45 与 IHP typical，SHA 分别为 8d540a4d…db4e9b1、7677a891…8986b396，与上一轮公开语料一致；历史 OpenTimer Nangate 文件 SHA 为 2efd0b32…e55895，与本次文件不同，因此不把旧网表直接当成本次配对结果。
- 新远端隔离目录 /home/wzh/my_code/netlistGraphBuilder/liberty_synthesis_20261110；第三方库 /home/wzh/open_source/ngb_liberty_synthesis_20261110。47 份原 RTL 已同步；合成使用 2 个并行进程、每例 180s 预算，输出目录必须新建，禁止缓存复用。
- 两库各 dp_001/eq_001/sop_001 共 6 次 pilot 综合 check -assert 全通过。初版核验失败于实例名：Yosys write_verilog 默认将内部名称简写，JSON 保留原名。官方本机 help 明确 -norename 可保留名称，修正导出流程重新生成；这是测试数据对齐问题，尚无 reader 缺陷结论。
- 核验进程读取 Nangate 时出现异常耗时，30s 诊断超时仅到 Reading library；增加分阶段短时诊断，保留最初日志。解决 pilot 对齐和耗时后再启动全量，不跳过失败。

# 2026-11-10 LIB-S02 / LIB-S03 — pilot 配对通过

- `write_verilog -norename` 重跑的 6 例均通过综合及 reader 配对校验，290 cell、1077 pin 的类型/方向/逐位连接匹配 Yosys JSON，图无诊断，推断来源均为 library；未修改运行时代码。
- 独立扫描诊断解析 Nangate + 建模约 2.4s；原核验最终也完成。远端此时负载约 79/96 CPU、可用内存约 227GiB；耗时波动原因未定，不据此修改产品预算或宣称性能通过。Yosys 二进制约 557MB，脚本校验 SHA 改为流式读取以避免整文件内存分配。
- 进入两库 × 47 RTL 的新目录 full 全量综合，仍使用 2 并发、每例 180s；新增 manifest 完成标记与预期数量检查，防止依赖验证误读未结束的运行。实际浏览器代表例正在执行。

# 2026-11-10 LIB-S03 / LIB-S04 — 验证工具负对照与页面诊断

- 首轮和同限制浏览器重跑都在初始 goto/load 45s 超时，尚未导入 Liberty；重跑的 HTML 停留 Ready，5s 失败截图未取得。增加网络请求/页面错误现场收集，等全量综合结束后串行复核，不扩大 timeout、不改变产品。
- 增加三个独立负对照：给真实新网表错配另一库，修改 oracle 中一个输入方向，修改一个连接 bit；要求结构核验器逐项拒绝并退出失败，以检查正常样例全通过不是宽松断言造成。负对照只写新建的 dc_runs 子目录，保留原始输入及哈希。
- 负对照 3/3 按预期拒绝，分别命中 library-missing-cell、Non-input edge target、different Yosys net bits，外层控制测试通过；记录在 pilot_named/controls。首次全量超时 Nangate dp_018（181.083s），日志已完成 ABC，停在后续 Liberty frontend。先继续完整批次，结束后按相同 180s 单独重跑超时例，保留初轮全部失败，不计未完成产物。

# 2026-11-10 LIB-S02 — 综合产物生成预算修订

- 后续 dp_019 也在 ABC 后的 Liberty frontend 达到 180s，dp_020 达到 180s 时仍在 synth/techmap；这些运行没有形成完整配对产物。普通 eq_001/002 分别耗时 57.826/52.536s，与 pilot 有明显差异，具体系统原因未定。
- 修订“同 180s 单独重跑”安排：首轮仍完整执行并保留 180s 成败；仅对失败项在新目录采用串行 600s 上限，目的是取得可检查产物，不用于证明原 180s 综合预算通过。RTL、库、Yosys、优化命令保持相同；原有产品 mapped 45s/布局门禁与 reader 性能预算不改。
- 新增严格的 manifest 合并工具，核对综合器/库/RTL SHA、原始 94 项集合、各次运行完成状态；每例保留 attempts 与来源 manifest SHA，禁止失败重跑覆盖已成功产物。最终报告区分首轮结果与补充功能验证。

# 2026-11-10 LIB-S04 — 增加有标记的浏览器诊断模式

- 本次 npm test 的源码/registry 扫描单项记录 141232ms，初始页面两次仍在模块加载时达到 45s；当前源码与上一轮已验证快照相同，具体慢点仍未定。默认浏览器 45s 检查保留为失败，不能称为通过。
- 为取得用户要求的实际输入功能证据，另加显式 `NGB_LIBERTY_BROWSER_TIMEOUT_MS=600000` 诊断模式，结果标记 diagnostic、记录页面就绪时间。默认仍为 45000ms，产品 runtime、原 mapped 与 parser 门禁不改；诊断成功仅说明在该预算下的导入/显示语义成立，不消除原 45s 失败。
- 诊断模式已进入真实 Nangate 导入并绘制 dp_001 的 125 个 cell；选中详情断言失败。审查事件入口确认测试发出 click，而产品 Single/Compare 均监听 pointerdown，未触发选中。修正测试事件并增加 is-selected、Compare side 和推断来源断言，同时等待异步画布节点数；原失败保留，运行时代码不改。
- pointerdown 版 Nangate 三例全部通过后，发现原测试试图用单个 tc 模块进入 Compare，违反既有“两份不同模块”要求；该测试不能作为 Compare 证据。修正为复制真实 SOP 映射模块，只改第二份 module 声明为 tc_peer，保留所有 cell/pin/连线；派生输入写在测试输出目录。先停止已知无法完成的单模块等待，再重跑修正后的流程。

# 2026-11-10 LIB-S02–S04 — 全量结果收口

- 首轮 94 次：90 通过，4 超时，均为 Nangate dp_018/019/020、eq_011。串行 600s 功能复核分别 2.556/3.368/7.778/2.056s 全通过；不将这次较大配置预算冒充首轮 180s 全绿。合并 manifest 保留每次 attempts、来源 SHA，94 例输入身份匹配。
- 最终全量结构校验 94/94：106324 个 cell 实例、422000 个 pin 检查，逐位连接与 Yosys JSON 一致，库推断来源与方向全部一致，图诊断零。Python 独立 oracle 覆盖 Nangate 29、IHP 27 种实际用到的 cell；56 种接口零差异，34 种可识别组合单元的 264 行真值表一致，2 种顺序单元分类通过。
- 修正测试输入后，浏览器以默认 45000ms（diagnostic=false）通过全部 6 个新网表导入、两库的 Compare 左右侧选择/库来源检查，pageerror 0；两次页面就绪 1724/1719ms。已查看两张最终 Compare 截图；日志 browser_corrected.log，报告 full/browser_corrected/browser_report.json。先前超时、错误事件、无效单模块输入与主动终止记录保留。
- 本轮首次 npm test 为 925/926，唯一失败是隔离副本遗漏两份既有 docs/design 契约文件；补齐原文件后完整重跑 926/926、38.29s。最终运行时 247 文件 SHA 与本地全部一致；本轮未修改 src、布局、parser 性能预算或原有 mapped fixtures。
- 可复跑综合、严格 manifest 合并、Yosys 逐 pin/bit 核验、独立真值 oracle、负对照、浏览器测试工具均已保留。最终报告正在补全来源与复现入口，未 stage/commit/push。
- 最终报告 `docs/research/liberty_synthesis_validation.md` 完成，阶段计划和原验证报告已添加入口，LIB-S01–S04 全部收口。相关文档 16 个相对链接无缺失，diff 空白检查通过；小型报告/截图已取回 ignored dc_runs。原始大文件、所有失败/补跑产物仍在服务器。
- 分支仍为 codex/liberty-reader，无暂存、提交或推送；任务开始前的用户改动及原 47 份 checked-in mapped fixtures 保留。未新增运行时依赖，未改动原有布局门禁。
# 2026-11-12 UI-U0 — 工作台基线与实施开始

- 用户授权按 UI 计划持续完成开发；基线 HEAD `0446644`，保留用户 `.vscode/settings.json` 修改。
- 远端隔离目录 `/home/wzh/my_code/netlistGraphBuilder/ui_workbench_redesign_20261112`，baseline/candidate 分开，源码包17.4MB；原始全量单测1061/1061通过。
- 原始 workbench、Liberty、process-log 浏览器基线均通过，pageerror为空。复用既有 Playwright 1.64.1 与 `/opt/google/chrome/chrome`。
- U1–U6 分工迁移唯一DOM入口、外壳偏好、Inspector和业务事件，未修改布局/provider算法。后续先真实浏览器可达性，再受影响的回归与离线包。

## 2026-11-15 AIG 主界面接入开始

- 核对现有计划，P0–P5 尚未启动；F-AIG-01/F-AIG-02 明确不在本轮。
- `git status --short` 初始仅 `.vscode/settings.json` 修改，保留为用户改动。
- 已读取项目约束与领域技能；Simple 冻结，不修改其算法、策略或期待值。
- `mfs-remote` 非交互 SSH 可用，Linux x86_64。准备隔离 baseline 与 candidate，测试/依赖/临时日志留远端。
- 并行职责：P1 导入模型；P2 离线 Graphviz/Worker；P0 基线；主线程负责 Scene、领域工作区与主界面装配、最终收尾。
- 下一步：先固定模型/几何接口，完成实际流水线再接线。当前尚无本轮通过结论。

### AIG P0 完成 / P1、P2 专项验证（2026-11-15）

- 基线 HEAD：`b305189029f4ccf867fb7eed622c22ee6d9785b3`；远端隔离目录 `aig_integration_20261115/baseline`，Node v24.16.0，Chrome 146.0.7680.164。
- `npm test` 1198/1198；architecture 287 modules / 693 edges、0 unresolved / violations / cycles；workbench e2e 通过，UI-workbench 9/9。
- `MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases` 47/47，硬违规 0，默认 provider `native-layered`，最大 layout 39197 ms、heap 540 MiB。
- `npm run benchmark` 默认 provider：1024/4096/8192 节点 median layout 344.0/1515.1/4032.5 ms，全部 routed、0 violations。与 mapped 同时运行，耗时属于当时主机负载观察，不当作绝对阈值。
- 六个 Simple 冻结模块及 layered helper 哈希、默认/显式 Simple 的 Whole/Focused/manual override 代表几何保存在 `baseline/dc_runs/aig_baseline/`；无基线失败。
- P1 专项 14/14（591 ms）：双格式/重复 AND/对称身份/声明重排与改名/极性槽位/常量/别名/OFF cover/错误诊断/关键边/Unicode，以及 1200 层链、10000 PI+PO 宽图；日志目录 `aig_integration_20261115/model_tests`。
- P2 固定 Viz.js 3.31.0 / Graphviz 16.1.0，单个本地 ESM 内含 WASM，无单独字体/WASM 请求；专项 6/6，真实浏览器 10 项通过。冷 Worker+WASM+layout 186.4 ms，热 2.3 ms（单次观察）。覆盖断网、json/dot_json、平行曲线、取消重建、超时和 Unicode。
- 运行期间出现并行的 `src/layout/measured_elk_layout.js` 与 `tests/unit/elk_port_adaptation.test.js` 修改，归属其他工作；本任务不改写，最终比较区分其影响。
- P3/P4 已进入真实流水线与工作台集成验证；当前不宣称主界面验收完成。

### AIG P3/P4 集成通过，P5 验证中

- 真实 `parser → model → pipeline → WASM → curve geometry → lazy Scene → ArtifactStore → DOM` 已通过成对结构/几何/SVG 检查；高亮与选择保持布局请求、源模型与几何不变。
- 主界面浏览器 6/6 场景通过：Compare→AIG、双格式同图、搜索/侧栏/逐边连接选择、SVG、会话刷新、错误保留旧图、宽窄屏、快速文件读取乱序/取消、跨文档拖动、存储被拒绝。无页面错误和外部资源请求。
- 修复候选会话创建失败遗留文档，以及旧 pan/file-read 回调影响新文档的问题；增加独立生命周期边界测试。正常浏览器之外的恶意/不兼容存档会被拒绝，继续保留可用浏览。
- 1920px 与窄屏截图存于远端 `candidate_browser/dc_runs/aig_workbench_final_2/`；审阅用小图复制到本地 ignored `dc_runs/aig_integration_20261115/`。人工检查命名、形状、BT 层次、箭头、虚线、叠加选择与两栏可读性。
- 首轮完整单元 1236/1236；最终全节点 mapped 47/47、0 violations、默认 native-layered，maxLayout35872ms/heap546MiB。代表性几何和全部 Simple 冻结哈希与基线一致。
- Graphviz 无上限 simplex 在 80 单位重汇聚压力图（323 节点/481 边）超过 20s。采用具名 `nslimit=2,nslimit1=2` 后约 2.0–2.2s，链形 283ms、宽层97ms、高扇出95ms；规模未缩减，四例完整曲线/箭头/ID/BT 层次/重复几何通过。原失败保留于 [有界策略研究](../research/aig_graphviz_bounded_policy.md)。
- Windows 构建必须调用 Windows .NET 编译器与启动器，因此仅发布构建和平台烟测在本机进行；完整测试和性能工作继续远端。使用 `-SkipTests` 复用已通过远端全量单测，`-PackageSuffix aig-validation` 将审阅包写入独立路径，保留既有发布包，不发布外部 release。

### AIG P5 收尾完成（2026-11-15）

- 最终送测快照完整单元 1240/1240；architecture312/736零问题；workbench通过、UI9/9、AIG6/6、四类浏览器性能8/8、文档链接无缺失。精确结果与命令见 `docs/reports/aig_integration_acceptance.md`。
- Windows 独立验证包构建成功，本机 Chrome 实际验收两格式真实 WASM 同图、网表启动/恢复，无页面错误/外部请求；SHA-256 `b794355839505731c9c7cee5418c0d9eb036cafe075a9ae355d32e9924d36674`。已有发布包保留，未发布远端 release。
- 本机首次构建发现环境不提供 Get-FileHash，改用与既有脚本一致的 .NET SHA256 流式校验后通过；首次烟测等待文案不匹配（实际为 Loaded built-in sample）修正后通过，未修改产品行为。
- 512层链在20秒预算内仍超时，作为压力边界保留，未扩大超时；该失败不会破坏当前可用视图。
- 并行 ELK 文件在验收后仍有外部修改；AIG 源码与包内检查一致，只有该外部文件不一致。测试与包的结论限定于记录的快照，不覆盖别人后续变更。
- P0–P5 全部完成；计划、架构、设计、使用说明及发布资源契约已更新。F-AIG-01/F-AIG-02 继续后续排期；无 Simple 改动，无提交/推送。

- 最终补齐新 AIG 文档提交时两侧列表滚动位置重置；6/6 主界面测试及 Windows 实际包烟测再通过。独立验证包最终 SHA-256 更新为 `496951cb61887ba97079f6649dfd731a53832b76acb175cc353efe64cbd4babc`（上文 hash 为首轮包的历史记录）。
- 重跑命令曾误用 Graphviz 独立脚本的 NGB_CHROMIUM_PATH 给工作台脚本，导致找不到 Playwright 默认浏览器；按既有 NGB_CHROME 指定已安装 Chrome 后6/6通过。已在验收文档分别记录两个环境变量，未下载浏览器或扩大本机计算范围。

## 2026-11-29 AIG-B0–B3 开始

- 用户目标：建立 Graphviz dot 视觉效果基线，研究 ELK Layered 代码；最终提高性能并保持视觉与布局质量。已确认允许坐标/曲线不同。
- 已读 project-lifecycle、competition-flow、linux-ssh-workspace，以及项目约束和 AIG 曲线边界。先前对话中的只读调研属于背景，不冒充本轮实验。
- 环境检查：HEAD `3e4995310474052c828a8e5345c31a0d600b0051`；工作树存在用户 Netlist/launcher 等修改，保留。SSH `mfs-remote` 非交互可用，项目父目录已有多项实验，采用新隔离目录。
- 执行前计划：先固定语料与两种生产策略，建立有界采集器及基线测试；源码研究并行；远端真实运行，保存完整几何/SVG/指标与失败；视觉检查后形成报告和实验路线。
- 验收：可复跑、源与输入可追溯、完整图与 Focused 分离、确定性与失败可见；不宣称未实现的加速。原始工具输出尚未产生。

### AIG-B0 环境与语料核查

- 远端独立目录已建立：`/home/wzh/my_code/netlistGraphBuilder/aig_dot_baseline_20261129_0035`；转移1257份已跟踪/相关未跟踪源码文件，压缩快照约5.8MB，`snapshot_manifest.json` 保存逐文件字节哈希。不含 `.git`、密钥、依赖目录或历史 dc_runs。
- 源码快照 `npm test` 在远端启动，日志 `dc_runs/npm_test.log`。正式布局计时将在单测结束后运行，避免本任务自身竞争CPU。
- 语料核查已写入 `docs/research/dataset-survey.md`。源码研究和工具实现分别并行，未改生产布局。
- 执行偏差：一次包含嵌套 Python 引号的 SSH 探测没有运行预期命令；简化为只读 shell 命令后确认 Node v24.16.0、已有图像渲染虚拟环境和 ELK 固定源码目录。无远端覆盖。

### AIG-B0 范围追加：开源 BLIF 与 128 位加法器

- 用户要求丰富视觉对比用例，并查找此前性能对比过的128位加法器。
- 扩充计划：在原有12语料/两视图基础上追加官方 EPFL 组合BLIF的加法器、移位器、译码/编码、转换、路由及控制类。锁定来源commit、许可与逐文件哈希，原始开源数据放open_source，必要AND2转换与日志放任务dc_runs。
- 定位历史：本地已跟踪样例未发现128位加法器；正在核查相关旧聊天与远端已有mockturtle/EPFL语料。不能将新获取的同名算例当成历史同字节文件。
- 工具新增可选外部corpus manifest入口；失败case继续纳入汇总。完整大图超时也必须保留，不只展示成功子图。

### AIG-B1/B3 第一批完成

- 新增研究采集器已在远端通过7项专项测试，包括真实WASM、几何破坏负对照、超时/取消、跨Worker原始异常、外部manifest与禁止覆盖。
- `builtin_baseline`：12语料×2view共24/24完成，shared DOT/BLIF在两view语义与几何相等；重复与排列检查全部通过。
- 代表warm engine API中位数：长链Standard/Logic约222/299ms；重汇聚约1812/1937ms。该口径含Graphviz render与JSON解码，3次样本不作可靠P95估计。
- 最终源码快照 `npm test`：1706通过、1跳过、0失败，共1707项；日志 `dc_runs/npm_test_final.log`。所有采集发生在单测之外。
- CairoSVG2.9.1/Pillow12.3.0图册已生成并复核：shared/structure/names/Focused两模式8图，节点形状、箭头、反相虚线与边界标签正常；不是浏览器首帧指标或全图避障证明。
- 开源EPFL追加语料仍在获取验证中，本阶段尚未收尾。独立代码审查推动补齐Scene唯一边身份、成对失败日志及vendor实际版本校验；曲线交叉/穿节点指标明确未实现，不伪报零。

### AIG-B0-D / B1 / B2 / B3 收尾（2026-11-29）

- 官方EPFL固定82d8cc…的9份原始BLIF全部验证Git blob/SHA-256与生产导入，均为两输入，无ABC转换；保留MIT许可。已收入tests/fixtures/aig/epfl（约274KB），可离线复跑。
- 128位adder：256PI/129PO/1020AND；布局显示1405节点/2169边。官方AIG与既有mockturtle副本字节一致。相关旧聊检索发现4/16/64位历史测试，尚未证明旧128位聊天输入身份，报告明确不混用旧数据。
- EPFL完整图两视图18项：15完成、priority/adder/bar的Standard均layout-cold超20秒；Logic View全部完成。adder Logic warm中位数828.60ms，bar5478.24ms。退出码1和原始scope/stack失败JSONL均保留，不将有失败的采集写成全绿。
- 总矩阵42项尝试，39成功SVG，3超时；成功项排列/重复一致且bbox重叠筛查0。曲线交叉/穿节点指标仍null，未来补独立评价器。
- 新增离线语料校验与109组128位独立BigInt算术oracle：2/2通过；基线工具7/7，Python准备器4/4；最终远端完整npm test1708通过、1跳过、0失败（1709总数）。日志dc_runs/npm_test_epfl_final.log。未修改生产布局，无需Netlist mapped或发布重建。
- 图像检查：小图8图、EPFL ctrl/router/adder/bar两模式概览及局部窗口。确认曲线/箭头/反相/标签基线；adder长斜线和bar扁宽全图在Fit时不可读，ctrl/bar通道拥挤，均记录为参考局限，不将计算完成当可读性通过。CairoSVG2.9.1/Pillow12.3.0，Arial替代为Liberation Sans。
- 固定ELK源码调研与方法文档完成，明确样条模式风险、成对依赖扫描、长边dummy候选与尚未完成的Graphviz源码审计。路线E1–E3仍planned，不声称已有高性能新后端。
- 本地只回传小型指标/预览及4.3MB压缩图册（展开55MB，39原始生产SVG/42outcome），大原始几何和日志仍在远端任务dc_runs。图册SHA256 c87945948fcf18c54a7e46959fe7bbad957ef20d442628afd8c5e361dc1b52eb。
- 文档链接检查932项、0缺失，git diff --check通过；最终源码快照身份由manifest确定，其他聊天新产生的无关工作树修改保留。未暂存、提交或推送。
- 阶段完成：B0–B3与B0-D已完成基线交付，失败原样纳入基线。下一阶段入口为曲线质量评价/独立留出集和相位profiling，然后按证据选择专用分层/排序/曲线路由原型。

### AIG-E1 开始（2026-11-29）

- 用户授权继续自研 AIG 曲线后端并重点验证128位加法器；沿用已确认的视觉/质量一致、坐标和路径可不同口径。
- 已检查工作区：其他聊天的 Netlist/launcher 修改现已暂存，全部保留；本轮只新增独立研究模块和测试，追加本路线文档，不修改生产布局。
- 执行前计划已追加 E1-Q/P/C/V。先完成独立质量评价和中性 measured DAG 原型；节点样式/尺寸使用固定测量输入且丢弃参考坐标与路径，显式记录 measurement 排除项。远端新目录运行，不覆盖 B0–B3 冻结证据。
- 下一步：并行开发评价器和分层/曲线路由核心，主代理负责测量边界、对照采集、远端验证与图像审核。

### AIG-E1-Q/P 首次运行

- 新隔离目录 `/home/wzh/my_code/netlistGraphBuilder/aig_fast_layout_20261129_e1`；当前工作树相关1235文件快照4.85MB，未覆盖旧基线。首次远端18项测量/曲线负对照/研究Worker测试全部通过，日志 `dc_runs/boundary_tests_01.log`。
- 原型已实现独立DAG分层、有界median/barycenter sweep、Fenwick交叉代理、isotonic坐标压紧和逐层通道三次曲线；借鉴ELK相位设计，但不是完整BK或ELK spline代码移植。没有生产src改动。
- adder首轮两view在候选路由阶段拒绝非单调通道，失败完整保存 `dc_runs/adder_initial`。初步定位名义width/height与实际Graphviz绘制轮廓存在量化差，需要以实际shape包络保护通道；尚未把此轮当成功测量。
- 同一评价器首次计算冻结Graphviz adder Logic报告46个疑似curve/node、643交叉；ctrl Logic为0个curve/node、2683交叉。正在独立核查疑似碰撞是否为源端点裁切误差，不放宽整条关联边的避障。
- 审查发现冻结artifact身份与参考重计结果需要更严核验，正在补来源哈希/真实pipeline测试；所有原始失败保留。

### AIG-E1-P 反向分层实验决策

- 原型通用shape包络修复后7项核心测试通过；adder_v02两view完成且重复/排列通过。Standard中位1163.56ms、80139dummy；Logic中位870.90ms、63885dummy，尚未优于828.60ms冻结Graphviz API基线。
- Logic最后一次warm分阶段：prepare27.21ms、ordering520.81ms、coordinates90.77ms、routing232.01ms；证据支持跨层展开为当前原型瓶颈，不能据此断言Graphviz内部瓶颈相同。
- 原型评价初轮因路径字符/候选预算返回incomplete，未报告零违规。将使用固定较大离线预算对两后端统一复核，保持旧记录。
- 受控下一步先写入计划：仅Logic允许所有有富余层数节点反向拓扑收紧至最早后继之前，不只移动PI；保留旧input-only政策作为消融。Standard保持原层约束。
- Graphviz疑似46个穿节点全部为自己的source，44个PI和2个AND，实测微小裁切侵入。评价器新增严格限长度/深度的endpoint裁切单列，不豁免后续重入或非关联节点。

### AIG-E1-P v03 阶段证据

- adder_v03：反向拓扑收紧630个节点，将Logic dummy63885→381、跨度66054→2550；5次warm候选中位36.08ms（28.25–59.45ms），同轮生产Graphviz render+JSON中位822.57ms（810.68–828.27ms），每次重计几何与冻结参考一致。该差值仍排除候选字体测量，不标作端到端加速。
- Standard保留层约束，仍80139dummy，中位994.81ms，可完成但缺已完成的同view Graphviz视觉参考；不能用20秒超时算倍数。
- 独立评价完成：Logic硬curve/node0、arrow/node0、node bbox0、自交0；但交叉1741对参考643、共线1000对0、总线长比1.836，质量拒绝。Standard共线923，亦拒绝。对应全部约束/原始裁切侵入记录保留。
- 首轮实际SVG复核显示旧input-only图有大量长通道，视野/局部密度差；不能将布局可计算视为可读性。下一项端点几何排序实验已先记入计划。
- 测量/质量/研究工具真实流水线及篡改负控测试累计32项通过；新分层专项等待最终完整测试一起确认。

### 用户纠正主要源码参考方向

- v04端点排序将adder Logic共线1000→0、实际交叉1741→1421，等于当前proper-layer代理，证明该版本路由没有额外增加交叉；Graphviz仍643，线长比1.794，质量仍拒绝。5次warm候选38.39ms、同轮Graphviz826.18ms，不作为等质加速结论。
- 用户指出中间对比图效果不好，询问源码参考深度；已明确当前是简化独立原型，不是Graphviz或ELK逐相位复现，完整BK未实现。
- 随后用户明确主要指Graphviz，ELK属于Netlist路线且未必适配AIG。接受纠正：撤回优先ELK/BK安排。该轮仅只读ELK greedy源码，未写入greedy代码。后续以固定Graphviz源码逐阶段对照为主，保留现有结果为失败对照，不切换生产后端。
- 下一步先补齐Graphviz固定版本源码和相位差分，定位rank、排序和坐标/曲线各自差距，再选择实现，不继续照搬Netlist路线。

### AIG-E1-D1 源码与层分配差分

- Graphviz16.1.0官方完整源码取得并校验，路径 `/home/wzh/open_source/graphviz-16.1.0-aig-research/graphviz-16.1.0`；官方包SHA256 `0f661718f3e5268dc3bad0fb53ab646605d26db70f4080799aff1dc2f61783c3`，tag commit `e41c710710be080ad37af1b51c6e2f8beffa9ee5`，EPL-2.0。关键源码逐文件hash留在父目录 `source_files.sha256`。
- `audit_reference.mjs`只读对比冻结Graphviz与v04：adder Logic的1405节点层分配逐节点相同，均257 occupied ranks、跨度2550、381 implied dummy、最大跨度3。不会把参考坐标或层序输入候选算法。
- 源码揭示实际不同：rank使用network simplex；position以节点顺序间距约束和边SLACKNODE构造辅助图后network simplex（不是BK）；mincross有双初序、跨度加权median及transpose；spline是box通道→polygon→shortest path→受障碍约束的拟合。原型isotonic和固定逐层点并非这些相位的等价实现。
- 先在已一致的rank基础上隔离排序实验E1-D1，计划已登记；原型v04全42case矩阵作为失败对照保留。后续视觉不足仍须继续坐标/曲线相位，不能只凭交叉下降晋级。

### AIG-E1-D1 完成专项，继续坐标差分

- 真实Graphviz源码参考排序v05：adder Logic proper与最终曲线均639交叉（参考643），5次warm候选93.46ms、同轮Graphviz819.06ms。节点/箭头碰撞、自交、共线和端点侵入均0，重复/排列通过。
- 图像同节点裁剪仍显示原型较规则的S弯，线长301370.82对188245.44，比例1.601；整体视觉尚未达标。下一步已登记E1-D3：只平移整层验证dot水平长度目标的可解子空间，不冒称完整坐标NS移植。
- v04全矩阵42/42完成，其中priority/bar两view曲线评价触发固定20M候选预算返回incomplete。7项微小source舍入侵入已独立定位并通过明确endpointClearance=0.001保护原型序列化出口，不放宽评价器。
- dot源码内置phase=1/2/3允许同生产WASM采集rank/order/placement；已实现独立Worker相位oracle，真实4阶段及失败路径测试通过、adder采集完成。native辅助构建也成功，原源码不修改、未系统安装；native耗时不用于WASM性能比较。

### AIG-E1-D3 完成专项

- v06一次整层中位数平移将proper段水平L1从218122.50降至122624.28；总曲线长度比从1.601降至1.147，交叉仍639且所有碰撞/重叠0，5次warm中位95.72ms。整体由窄直立变为连贯斜向；实际同节点局部图仍有强制竖向接入造成的S弯。
- 下一步已登记E1-D4：依据AIG无固定物理端口与dot最短路径原则，先验证安全可见的相邻层直线，按真实形状和箭头独立避障，仅在通过时替换，跨层/平行边保留通道。它是受控子集实验，不冒称完整Graphviz样条移植。

### AIG-E1-D4 与全矩阵初次收尾

- v07 adder Logic：1914条相邻层边通过直线与箭头避障，255条长边保持曲线；交叉639对dot643，线长192701.81对188245.44（1.02367倍），各类碰撞/共线/端点侵入0。5次warm候选137.84ms，同轮Graphviz811.01ms；测量成本边界不变。实际同节点图明显减少了S弯，保留完整SVG与概览/局部对比。
- 完整矩阵 `full_dot_v07` 为41完成/1失败；Standard adder在coordinates阶段达到50,000,001 work而失败，原stack/diagnostic已保存。其余完成项34通过必要数值筛查（仍需视觉复核），3项交叉高于参考，priority/bar的4项评价预算不足。未把这组实验宣布为产品等质通过。
- 按E1-D5计划给有界排序搜索单独子预算，保持原总上限，恢复最佳完整排序而非耗尽后失去可行结果；所有失败和参数版本保留。
- 同固定源码native与生产WASM：adder phase2的1405节点rank/order完全一致；phase3比较经源码%.5g逐值量化解释后全部相容，原0.48点差异/旧失败仍保存，不声称内部double完全一致。

### AIG-E1-D5 与最终验证检查点

- `full_dot_final` 42/42计算完成；Standard adder通过30M搜索子预算恢复best，总work34,515,883（低于不变50M），warm中位3172.94ms，几何/重复/排列通过，明确searchTruncated warning。该view没有成功的Graphviz视觉参考，仍不宣称等质或精确加速。
- Logic adder最终配对5次中位143.51ms（133.14–184.46），Graphviz805.93ms（799.60–811.05）；交叉639/643、线长1.02367倍、全部碰撞/共线0；图形hash `9b088fe8b232ccf578daafc1784d15435224f38fc001eaeeb96cf5731a14141c`。
- 最终42矩阵：34项必要数值筛查通过但尚需视觉判断，ctrl两view/router Logic共3项交叉高于参考，priority/bar两view共4项评价超过固定候选预算，另adder Standard参考不可用。全部状态保留，不宣布全后端达到目标。
- focused final共46/46通过；常规benchmark选用默认native-layered全节点128/512/1024各1次，全部routed、违规0，仅作未修改产品链的冒烟，不作为AIG加速证据。
- 首次完整npm test 1754通过/1跳过/2失败，定位为初始远端源码快照遗漏root index.html/styles.css，两个失败都读缺失index；补传这两个原样文件后在新日志 `npm_test_complete.log` 重跑，旧失败日志保留。没有修改产品代码来修复快照问题。
- 工作期间另一聊天已提交其既有修改，当前HEAD变为c67a1d6d…；已逐字节核对442份src/Graphviz文件与远端计时快照一致。本任务未暂存、提交或推送。

### AIG-E1-D6 用户曲线反馈与开始记录

- 前一版完整npm test最终1756通过、1跳过、0失败（1757项）；远端`dc_runs/npm_test_complete.log`保留。42项图册/adder同节点局部PNG已生成，但尚不标记视觉验收完成。
- 用户新反馈“弯折的曲线好丑”；实际复核`full_dot_final/adder_detail.png`，相邻层已经直线，但255条跨层边仍经过每层dummy并被强制竖直切线，局部呈不自然的重复S弯。这是路由策略限制，不能以交叉639优于643来否认视觉问题。
- 在E1-D6固定节点布局，先试验跨层唯一边的安全可见直线；参考Graphviz最短路径原则而非ELK正交路由。旧结果保留为消融；新候选必须通过独立几何检查、排列和同节点图，测试/渲染继续在既有mfs-remote工作区执行。

- D6 `adder_d6_visible_all`：尝试255条长边，54条直线通过、201条被shape遮挡；全2169边交叉仍639、碰撞/共线/端点侵入0，线长比1.01625。5次warm候选145.65ms；仅为小实验，不更新默认。空间查询沿线窄框覆盖代替长对角线AABB，独立审核无漏候选问题，远端专项通过。
- D6不能完整解决反馈，已登记D7：安全单弧候选避免逐层反复S弯。Graphviz固定源码`routespl.c:451,482`实际先Pshortestpath后Proutespline；本轮只是受控单弧子集，完整通道/最短路径仍未实现。独立曲线样式诊断并行补充，不以新样式指标替代碰撞/交叉检查。

- 独立`curve_style.mjs`在0.2展开精度下，D5 adder非直边255对Graphviz8；255条候选都有转向符号变化，Graphviz仅1条。累计绝对转角967.12对4.67弧度。软诊断不等于解析曲率证明，但明确解释了用户感知。工具8/8专项通过，原始报告`dc_runs/adder_curve_style_dot_vs_final_v1.json`。
- D6全矩阵42/42完成，但无通道约束的长直线在其他图严重增加交叉：chain18→299、reconvergent Standard4→2273、adder Standard1890→2348。所有完整评价仍无碰撞/共线；因此否决其作为默认策略。失败产物`dc_runs/full_d6_visible_all`完整保留，不能只用adder Logic的成功推广。
- D7计划据此增加原dummy层序通道约束：候选必须保留每个中间row的左右通道，避免绕开排序；直线和单弧均适用。再以全矩阵实测检查是否还有额外交叉，不能仅凭节点避障证明认为安全。

- D7 `adder_d7_smooth`：仅1条长直线+3条单弧通过，805个单弧候选被恒x整行portal拒绝，视觉改善不足；cross639、node/arrow collision0，但共线1（n643:0/n644:0），因此拒绝晋级。测试和算法安全审查通过不能抵销真实质量失败。
- 原因区分：恒x整行窄通道对于已经整层平移成斜向的布局过于保守；D8改为可选rank-plane保持每层中心顺序，shape避障仍完整证明，不放宽实际障碍检查。共线问题交由共享源射线诊断。原D7代码/结果作为消融保留，新实验/默认切换须经独立评价与视觉复核。

- D8 `adder_d8_rank_plane`：2条长直线+6条单弧，641交叉、碰撞/共线0，仍不能解决大部分S弯。单弧假设在当前位置/层序通道下不够，不继续调参数掩盖。
- D7共线根因：同源两边并非target中心同射线；替换后的中心直线与另一边原始中心附件首段重叠约6.48。修复须检查真实source stem，不能只比较目标方向。
- D9开始：按固定Graphviz源码的完整路由结构，先解原通道内短折线，再仅在必要拐点圆滑；代替每层强制中心/竖直切线。新实现仅研究目录，有界搜索、完整候选校验、失败原路由保留，不修改独立评价器或生产provider。

- 文档链接检查在本地执行轻量静态扫描：本地图像/图册是任务交付物，远端源码快照不含全部既有文档资产，为一次文件存在性检查传输所有历史图片代价不合理。计算/布局/渲染/单测仍在mfs-remote。

### AIG-E1-D9 实际加法器检查点

- `adder_d9_taut`：255/255长边采用新通道短路径，755个必要转角中701个圆滑通过，54个保持已验证的安全折线；639交叉、所有碰撞/共线/端点侵入0。实际shape/arrow与完整路径证明未放宽。独立120个固定seed通道的endpoint-DAG最短路oracle通过；研究专项总82/82通过。
- 同轮5次warm候选181.59ms，Graphviz811.00ms（计时边界依旧不等，不称端到端加速）。总曲线长度190037.67，dot188245.44，相差约0.95%。不以速度数字覆盖视觉缺口。
- 实际查看同一n409三列图：相比D5减少了弯曲幅度，仍不如dot简洁。样式诊断累计绝对转角967.12→538.32（下降44.3%），但有转向符号变化的边255→254、变化次数764→751，折返数量基本未解决。D9不是视觉达标。
- D6显示当前坐标下201条长边的直线确被节点遮挡；D9仅改路由仍254条非直边，而dot只有8条。后续应优先修改Graphviz辅助坐标/虚拟边对齐机制，不能继续把固定位置下的控制点润色当主要路线。D5–D8全部失败/不足保留，D9全42矩阵正在收尾。

### E1-D9 收尾：研究交付完成，视觉目标未完成

- `full_d9_taut`最终42/42完成。40项完整评价硬碰撞/共线0，bar两view评价不完整；34待视觉复核、6数值拒绝、2参考不可用。相对D5也有交叉回退（chain18→62，reconvergent Standard4→101），因此明确拒绝设为默认。priority两view与adder Standard的taut搜索3M截断warning已保存，所有边仍有完整安全路径。
- 远端最终`npm_test_d9.log`：1792通过、1跳过、0失败（总1793），33.64秒；`d9_focused.log`82/82。常规benchmark默认native-layered全节点128/512/1024，全部routed、违规0。没有修改src/Simple、没有新生产provider，因此未运行mapped/release重构门禁，也不将产品冒烟数字算为研究收益。
- 三列图实际已复核；D5与D9的完整42项SVG图册均保存到本地研究assets，原JSON/样式逐边数据/所有失败在远端。D9图册15,843,277字节，SHA256 `69ca739a5a51fa7d4f602292658e19bcc54e225f38c14bedc8ca3c37798d70a0`。最终矩阵源码集合hash `e43227385501b3e71e897cb73f9cf61f98ef79563c9a9ff6162cc52a0bc95743`。
- 结论与未完成项见[E1报告](../experiments/aig_fast_layout_e1.md)。E1研究步骤/失败评估完成；用户要求的Graphviz等质且更快的完整后端尚未完成，不伪称“曲线已修好”。下一入口E2-COORD优先Graphviz辅助坐标/长边对齐，保留全部反例。不提交、不暂存、不推送。

### E2-COORD 开始（2026-11-29）

- 用户明确要求继续源码级坐标求解/长边对齐：先128位adder达到dot视觉水平，再比性能并验其它BLIF。已建立E2-S/N/A/R/P计划；不再以路由控制点局部改良作为主方向。
- 起始工作树含上一轮全部未提交研究代码、语料与文档；未暂存/提交，不覆盖E1结果。已读项目边界与研究流程，mfs-remote连接正常。
- 分工：独立network-simplex求解器、Graphviz position辅助图构造、独立源码/oracle审查并行；主任务负责相位集成、真实adder/BLIF验收。先核查固定原始源码再写实现，不从参考坐标/路径反推候选输入。

### E2 坐标实现与首轮诊断

- 新增真正network-simplex及dot辅助图模块；专项求解器8项、辅助构造10项、Worker/日志8项远端通过。adaptor构造adder的381dummy/2550段/126条weight4与独立native oracle完全匹配。
- 新v2 oracle在postprocess前截取proper图，修正旧诊断真实/virtual混合坐标框架的问题；原结果不覆盖，不伪造aux观察值。
- 30M搜索在862 pivots截断。只为分离收敛问题的宽预算诊断完成1284 pivots、634 balance，直线边2167/2169、长边253/255；cross639对dot643，所有硬碰撞/共线0，线长+2.11%。同节点图已看，主体S弯消除；仅诊断不作性能证据。
- 首版全树重建消耗52.17M工作；正在用Graphviz增量cut/range机制减少重复扫描，保留30M/50M原预算。旧solver全42项质量筛查运行中，新的实现和最终矩阵另存。详细见[E2报告](../experiments/aig_fast_layout_e2.md)。

### E2 增量求解阶段完成，末端排序续查

- 增量cut/DFS与DAG快路径完成，真实adder原预算1284pivot收敛；增加owner搜索分配与终验/快照/布线预留，Standard adder恢复完整输出但坐标截断、评价不完整，未通过质量。
- `full_ns_taut_final`42/42完成几何；39完整评价hard0，34需视觉、7拒绝、1参考不可用。ctrl2/routerLogic/priorityLogic交叉回退，adderStd/bar2评价预算耗尽；相对E1的chain/reconvergent等退化也已入报告，未切默认。
- `npm_test_e2.log`1830通过/1跳过/0失败；产品默认native-layered全节点1024/4096/8192 benchmark均routed、违规0。研究计时与产品冒烟分开。
- 同轮5次adder为474.35ms，对照dot845.26ms，参考几何6次一致；候选字体测量排除，且首尾仍有外绕，未用这组数字宣布等质晋级。
- 首尾实图发现MSB残余绕行与局部order相关；transpose32消融反而更差，拒绝。继续固定源码的decompose DFS/class2邻接创建次序、median局部平局交换与实际mclimit=.25（MaxIter6/MinQuit2），增加独立dot-source策略，保留所有旧配置与结果。

### E2 最终源码排序、坐标与整体样条检查点（2026-11-29）

- `dot-source`完成源码邻接/DFS、median局部交换、三阶段与transpose停止规则；独立oracle核对adder257层/1786proper的rank/order完全相同，不输入参考排序/坐标。`dot-ns`原预算1314次pivot收敛，整轮work19.94M/50M。
- `dot-spline`按固定`route.c`改编整条折线的最小二乘/缩柄/递归分割，保留EPL版权通知；完整shape/portal/arrow证明与原子fallback。5条adder曲边全部接受，旧局部折角和反复转向消除；已实际查看主体、首尾和全部5曲边。最终交叉642/dot643、线长+2.35%、转向事件0/dot1，0.001复核hard0。
- `full_dot_spline`42/42输出，37项完整评价hard0；i2c2/bar2检查预算与adderStandard段数预算耗尽，5项不完整不算通过。reconvergent/ctrl/router/priority Logic交叉退化。相对相同排序坐标的visible-taut，14项交叉增加、23项不变；所有原失败/消融保留。ctrl/router实图也已看，未等质。
- 独立原因核验：chain Logic同源`n123:1/n124:1`旧0新2交叉，两者均在首个rank-plane之前，cubic多项式求交证实。说明当前完整shape检查不等于边间保序；下一步是Graphviz完整端点与层间连续通道，不是继续局部调弯。
- 所有计算结束后单独5次配对：candidate398.90ms（356.11–508.81），dot820.72ms（815.57–823.46），本计时边界降低51.4%/2.06倍；候选排除独立字体测量，不称端到端。6次dot几何一致，候选与全矩阵几何一致。源码hash均`229761e6359668b5e669b06303ce916a060983e202e5e41e9581bd513713ea87`；随后只有文档/README收尾，算法未变。
- 最终`npm_test_dot_spline.log`1859通过、1跳过、0失败，34.26秒。产品默认native-layered全节点1024/4096/8192 benchmark routed/违规0，非AIG收益。没有src/发布输入更改，未重复mapped/Windows release。
- 本地图册`review_e2_spline.tar.gz`17,287,889字节、SHA256`fbb94b7f719eb1deccaf63971f2f93aa7c6fb5027db0c2d43497a543b162c7d9`；原JSON/几何/日志留远端。小摘要、最终/反例PNG、详细报告与路线已更新。adder Logic达到本轮视觉检查点，但通用等质高性能后端尚未完成；不切默认、不暂存/提交/推送。

### Standard加法器效果展示

- 用户追问Standard实施效果；从既有full_dot_spline SVG在远端直接渲染并实际查看总览/局部，不重跑布局、不改算法。大量空白、密集跨层线束和重复弯折明确未达视觉目标。
- 核实80139 dummy、163406最终cubic；NS仅22pivot即配额截断，taut632次请求0接受，因无seed没有实际整体样条拟合。不能把已选dot-spline配置等同该图所有边使用新样条，更不能把质量检查未完成的observed0当无碰撞。
- 仅复制小PNG回本地研究assets，报告追加Standard实际失败证据；原37MB SVG及临时渲染脚本留远端dc_runs，未改生产/研究算法，因此不重复测试与benchmark。

### E3完整通道与Standard/EPFL修订开始

- 用户授权继续补齐Graphviz完整通道和端点扇出，要求解决Standard加法器及其它EPFL退化后重做验收。已检查git状态，保留全部未提交E1/E2研究资产；生产src无变更，Simple继续冻结。
- 计划分为源码通道实现、Standard/通用排序坐标规模处理、独立oracle/图形审查三条并行工作；根任务负责集成、控制实验与最终验收。工作继续隔离于tools/research，不调用dot参考结果作候选输入。
- mfs-remote与固定Graphviz16.1.0源码存在；新增E3远端工作区并保存独立结果。E2全部历史耗时/失败/20秒超时不覆盖。性能比较仍安排在视觉质量完成之后。

- E3-L首批证据：dirty-coordinate checkpoint使Standard同预算NS由22增至153pivot；源码等median局部交换的批量等价实现通过长度≤6全枚举，与literal/native一致，使Standard排序proxy交叉152956降至2307（尚未完整收敛）。不提高原50M总预算。
- 独立120秒诊断获得原Standard同WASM/DOT完整参考（65.74秒，非性能样本），保留原20秒超时。原生Standard同80139dummy；priority/ctrl/router Logic却分别只有3097/187/1767dummy，对照原型36520/411/3141。已明确为rank差异而非虚拟合并；开始原DAG rank NS+TB balance独立策略。

### E3中心拟合后裁切与完整矩阵检查点

- 新Logic rank NS+TB已验证9个EPFL；priority目标span从38484降到5061、dummy36520降到3097。bar达到每边minlen的理论下界，增加可证明早停，不能伪报执行过NS或树统计。多最优解和全局预算更保守的差异显式记录。
- coordinate dirty checkpoint、等价Fenwick reorder与source辅助图序列已集成；Standard排序proxy从152956降到2252，source NS仍截断。保留canonical/literal等消融及全部E2历史。
- 完整连续通道的旧固定x槽会误拒同侧直线。改为全组统一中心扇出窗口；再核对源码，补上center-port拟合后de Casteljau形状裁切，最后重新验证所有节点和箭头。回退旧taut与新通道证明分别计数，原始路径保留量不隐藏。
- 共用shape BVH避免长边空白区强制细分，只缓存同一条路由的不可变控制点证明；补可变控制点不能复用旧证明、空间查询独立穷举、原异常/Worker作用域和端点最终证明测试。
- `full_center_clip_v1` 42/42计算完成，原离线容量内39项完整hard0；3项bar/i2c检查不完整另做离线扩展，不当作0。chain交叉0/16，priority Logic1573对dot1590，adder Logic642对643。Standard adder2644但785条原路由回退，实际视觉仍未通过；reconvergent和cavlc Standard退化保留。
- 最新完整单测1890通过/1跳过/0失败（35.52s）；产品native-layered benchmark三档全图routed/违规0，非AIG性能样本。原20秒参考失败不改，priority/bar Standard的120秒诊断均拿到完整图。
- 为区分截断与模型缺陷，单列充分求解诊断（400M/1B、180秒），不改变50M研究默认/生产、不宣称性能。400M档仍排序和NS截断，说明不能靠放大预算替代继续优化。阶段报告为`docs/experiments/aig_fast_layout_e3.md`，工作仍未达最终目标。

### E3质量配置、跨段箭头及完整EPFL验收

- 原50M配置独立扩大离线检查容量后，原几何42/42完整hard0；原3项容量不足记录不覆盖。显式quality配置用2B总工作/240M排序/1B坐标、180秒阶段上限，原2N pivot和质量判据不变，先图形后性能，不把更多工作量当加速。
- `full_quality_multitrim_v1` 源码SHA `6026db994ce133729665fd204017ce288f19cd6435f610900fef3d5c0bf3da65`：42/42完整hard0，全部语义/输入不变性/排列/重复验证通过；相对可完整评价E2无交叉退化。原E2不完整分母仍保留。reconvergent变288/258，chain0/16；Standard cavlc55987、dec30919恢复交叉非退化。
- 参考`arrows.c arrowEndClip`补齐短末段跨段裁切，保留实际Bezier前缀，并重新证明新箭头和完整路径。所有EPFL的trimRejected归零，但部分替换仍被最终箭头/通道验证拒绝。相对上一quality，priority Standard交叉13664→13667，小幅增加未隐瞒。
- Standard adder排序proxy1507同native；最终1647交叉、线长+12.6%、cubic64829对dot23935、累计转角17880对8393。873直连/1021新样条/260旧taut/15原路径。实际查看n409端部及n656主体，重复台阶减少但未视觉等质。全部9个EPFL两视图的同节点700×460实图已生成并查看，逐例未通过点写入报告。
- 源码后序范围与原前序在真实Standard坐标hash/目标/pivot/balance完全一致，工作仅降0.008%，不宣称性能收益。固定同一候选坐标进一步试source-box邻居跳过、256段、取消内部reserve、aligned直段；有局部指标改善，但总体曲率/横向摆动仍不及dot。保留默认关闭的源码消融，默认仍partition/whole/64，不将其单例结果包装为全42通过。
- 当前代码最终npm test：1898通过、1跳过、0失败，35.39秒。初始隔离快照缺examples/reference的两次环境失败日志保留，补齐原资源后通过；无生产/Simple算法或测试预期变化。最终性能阶段仍未开始，没有新的等质加速结论。
- 原始图/数据/日志均留mfs-remote；仅小摘要及图册复制本地，报告/路线/README已更新，没有暂存、提交或推送。最终目标仍未完成，后续重点为完整box调整、逐边slack与实际路径间约束。

### E3自由端点：router 0与dec反向入点

- 再读固定Graphviz16.1.0 `Center`、`beginpath/endpath`、`maximal_bbox/neighbor/pathscross`，确认旧共享固定高度扇出槽不是dot默认规则。新增显式`dot-box`真实端点half-box；旧策略保留，生产与Simple不变。
- 精确定位dec74箭头误拒：裁切点落在容差内侧，反向翼边重算差2.22e−16触发回退。裁切改用真实边界，不改原碰撞容差；裁切后的corridor截取原区间，保留原墙面和已耗route quota。router po15则被po20已不存在的旧竖直stem阻挡，以一次冻结首轮几何的完整direct重检恢复；没有递归重试或跳过证明。
- router n0左右出点及居中竖线已接近dot；dec Logic74和Standard155改为右下入点。原Standard74也独立复核。实际Scene三方图、同规范节点/尺度、SHA及probe到最终矩阵完整几何等价证据保存在`endpoint_review_v1`。
- 隔离远程`e3_endpoints/dc_runs/full_quality_dot_box_v1`：42/42完整hard0，42/42节点不变、语义/排列/重复/输入不变性通过；源文件验后仍与manifest逐项匹配。但26/42交叉增加，Standard adder1652→2333、bar Logic380689→514283，chain Standard0→2775，全部保留，不认定整体视觉等质。
- 全矩阵恢复33条直线，原路径剩4条，旧taut另报。Standard adder926direct/982spline/258taut/3original，单次warm63.98s仅作非受控记录。npm test1917通过/1跳过/0失败；产品默认三档benchmark routed/违规0，不作为AIG加速证据。
- dec剩余小角经解析墙距证明由斜rank间墙约束造成，非箭头裁切/切线断裂。下一步为源`rank_box`矩形间隙与端点盒联合区域，继续保留hard/cross/实际视觉门槛。未暂存、提交或推送。

### 2026-11-29 P1：用户初步验收视觉后优化性能

- 用户明确“就这样吧，初步验收视觉效果。现在优化性能”。冻结dot-box的42项几何及规范化quality选项，暂停新的box/曲线模型修改。沿用linux-ssh-workspace，所有测试/重计算在独立`aig_fast_layout_20261129_p1`，验收快照只读保留。
- CPU profile定位Standard adder的排序和NS坐标热点。source排序复用邻居数组、缓存rank/version；source NS复用DFS typed stack，将树的入/出邻接和peer存入固定容量连续数组。没有更改搜索次数、零slack换基、tick、工作预算、候选或避障规则。单独typed-stack消融未见稳定提速，不作为独立成功结论。
- 42项在反转原始数组后，完整geometry hash及全部stats仍与验收版完全相同。374个solver全结果、1484252个tick、170软截断、34原始异常差分通过；深树、SCC、parallel及cache异常路径纳入单测。原初始深树fixture对canonical的错误zeroSlack预期已修正，早期失败日志留远端，没有修改Simple预期。
- 新性能工具使用原始Worker错误链和Process Log；完整源码/资产首尾指纹、独占输出目录、逐样本geometry及输入校验、串行AB/BA和排除预热均有失败测试。真实冻结案例冒烟先行；所有验证重任务结束后才进行正式性能测量。
- 42例×旧新×3次为252正式样本，另84预热，全部完成。Standard adder63.563→32.070秒（−49.55%，1.982倍）；priority Standard34.453→18.910秒；bar Standard26.561→18.033秒。42项中位之和164.661→101.593秒（−38.30%），首轮41项变快。dec Standard首轮+5.75%，另新Worker三预热五配对1055.68→1034.18ms，未复现持续退化；两轮保留，不改写全部确定提速。
- 最终npm test1931通过/1跳过/0失败；架构428模块/1073边，未解析/越界/环全0；47 full-node mapped默认native-layered全部通过/违规0；1024/4096/8192产品benchmark全部routed/违规0。产品冒烟时钟不作AIG性能证据。src/vendor/package与Simple未改，未发布。
- 报告为`docs/experiments/aig_fast_layout_p1.md`，小型来源、逐样本摘要、全42表及保真证据在`performance_p1_v1`；原始CPU profile、几何、JSONL和日志留远端。Worker共享RSS且未独立测峰值，本轮不作内存降低结论；字体测量、生产接入和浏览器端到端仍为后续边界。
- 最后串行完成生产Graphviz16.1.0 WASM加法器对照：两视图各一预热/三配对，全12正式样本保持各自冻结几何。Standard候选33.629秒/dot65.021秒；Logic804.85/856.35ms。候选不含独立字体测量、dot包含render+JSON，因此单列不同边界诊断，不宣称端到端或原生C加速；原20秒超时记录不改。P1第一批优化完成，未暂存、提交、推送或切换生产provider。

### 2026-11-29 P2：全部EPFL统一model→geometry性能比较

- 用户要求其余EPFL也与dot完整比较，统一计时且保留已验收视觉。只新增`tools/research/aig_provider_performance`与两组专项测试；P1原48文件、生产src/vendor/package及Simple未改。沿用linux-ssh-workspace，在独立`aig_fast_layout_20261129_p2`验证与计时。
- node-only真实诊断18项中17项不再匹配验收测量，最大差5.08绘图单位，宽高/椭圆半径不变。确认原因是`pos`五位有效数字与draw坐标精度不同，如dec n10的29805/29804.82产生−0.18相对偏移。没有回填旧offset、放宽hash或改变验收几何。
- 新候选API每次从model重新生成原测量来源完整dot，render/parse/转换/createMeasuredDag后运行冻结P1核心，全部费用计时；dot侧从同model生成所选视图并完成同类geometry。三项原Standard超时的采集来源保持Logic，其余同视图；来源均由冻结metadata核对，非按本轮耗时选取。明确这是当前混合依赖流程，不是独立字体测量或独立后端速度声明。
- 一例一Worker、两个独立WASM实例，各一预热、三组串行AB/BA；整次API一个180秒deadline，不在采集与核心之间重置。输入克隆、初始化、校验和IO双方对称排除。每样本fresh measured、完整stats和各自geometry hash必须相同；源码、vendor、所有消费冻结文件前后复核，原20秒失败保持。
- 20项focused通过，涵盖实际WASM/Worker、时钟完整性/每次采集、排列、测量漂移拒绝、原error/cause/stack与单次JSONL、API超时、CLI/独占输出、来源和首尾篡改。npm test1951通过/1跳过/0失败；架构428模块/1073边无违规。没有冒用P1的47 mapped和产品benchmark为P2新运行。
- 正式18/18完成，108样本+36预热全部保真，无新超时/失败。候选2项中位快、16项慢：adder Standard35.509/64.935秒，priority Standard21.591/22.874秒但范围重叠；bar Standard24.185/23.150秒。Logic全部慢；adder Logic1.652/0.845秒，dec Standard1.331/0.226秒。逐例中位之和131.136/132.201秒仅差0.81%，不足以支持全面提速。
- 报告`docs/experiments/aig_fast_layout_p2.md`及`performance_p2_v1`保留完整18项、每样本范围、核心/采集拆分与来源manifest。明确后续成本既含测量依赖也含中小图核心，不能仅去除前置就宣称都胜dot。所有大几何/JSONL/日志留远端；没有暂存、提交、推送或切换生产provider。

### 2026-11-29 用户要求提交冻结 AIG 自研布局研究

- 用户决定停止当前优化，提交保存以便后续需要时恢复。新增冻结记录与恢复标记 `aig-layout-research-freeze-20261129`；路线、总计划和执行状态明确 frozen，不将初步视觉验收视为全面性能达标。
- 提交范围包括本轮研究源码、测试、9 个 EPFL 原始 BLIF/许可、历轮报告、数值摘要和对比预览；生产 src/vendor/package 与 Simple 不变。四个历史 SVG 压缩图册约 53.13 MB 留远端并记录准确路径/大小/SHA-256，本地已有缓存不删除、精确忽略，不纳入 Git。
- 原 48 文件源码指纹不变；两个原带 CRLF 的研究文件设置精确字节保留，避免 Git 换行归一化破坏冻结指纹。沿用 P2 的 1951 通过/1 跳过及 18 项保真性能证据；本次仅归档，核对文档链接、源码/语料/图册校验值及暂存范围，不重跑或改写历史计时。
- Logic 逐例中位数合计为候选 27.941 秒 / dot 11.969 秒（2.33 倍），测量依赖及自研核心成本均作为未解决限制保存。所有旧“下一步”研究安排由当前冻结决定覆盖；只作本地提交及标记，不推送。
# 2026-12-11 Yosys C++ Plugin 参考实现

- 启动：读取 AGENTS、排障路由、Provider/快照契约及目标计划；工作树只有用户未跟踪 `yosys_ngb_bidirectional_qa_scenario_2026_12.md`，不修改该文档。
- 计划：补充 YCP-00–05 详细开发顺序、失败/回滚、七类验收门禁、两轮审查后逐节点提交规则。修正文件命名/可选测试路径冲突；性能/复用比例以实测为准。
- 环境：SSH 可用，Yosys 0.53/GCC11.4/Node24.16；远端隔离目录 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_plugin_20261211`。负载较高，完整日志/构建均留远端。
- 并行实施：通用模型/RPC、HTTP/SSE、Yosys 提取/入口分开实现，由主 agent 集成并逐节点复验；当前尚未签收实现节点。
- YCP-00 第一轮检视：统一 PascalCase、可选测试路径、FIFO 与保留字节预算，取消未经测量的复用/延迟保证；第二轮宿主适配审查确认流程可执行，补充 raw memories 拒绝及 Python derivation 诊断对照口径。远端 `npm run test:docs` 退出 0，1498 links/missing 0（`dc_runs/ycp00-docs.log`）；`git diff --check` 通过。计划节点签收，继续 YCP-01。
- YCP-01 第一轮独立审查修复：目录淘汰前预分配退休句柄、锁外释放大对象；Tracer 引脚方向索引消除 O(P²)、typed refs 校验；HTTP 编码预算错误保留 RPC id、accept 失败仍可 Stop/join。第二轮独立审查修复：UTF-16 字符预算、最终 stamp 后 DTO/metadata 预算、端口路径端点、canonical 排列确定性、层次 64 层及游标预算；取消停止登记闸门及 OOM 登记清理。所有原异常经 exception_ptr 注入窄日志 sink，sink 失败不遮蔽结果。
- YCP-01 无 SDK Debug 编译零警告；CoreTests/HttpTests 2/2 通过（4.34s），ASan+UBSan+leak detection 2/2 通过（6.27s），日志 `dc_runs/ycp01-{build,ctest,asan-ctest}.log`；含真实在途取消、50 publish 并发读取、HTTP 50 请求/有界拒绝、SSE gap/重放/停止与 listener 故障注入。通用层节点签收。
- 默认 npm 门禁实测：3538 tests，3536 pass/1 fail/1 skip，301.73s；唯一失败为未修改的 `hierarchy_overview.test.js` 原 50ms 门槛测得 111.65ms。当前服务器 load >100，原失败保留，后续单独复验，不调整阈值。架构 552 modules/1524 edges，零 unresolved/跨层/环（exit 0）。
- YCP-01 TSan 独立 2/2 通过（13.24s，`dc_runs/ycp01-tsan-ctest.log`），不以 ASan 代替数据竞争检测。Overview 在远端单独复验仍未过原阈值；本地仅对该轻量文件直接 `node tests/unit/hierarchy_overview.test.js` 复验 10/10 通过，未改代码/fixture/阈值，未转成本地完整套件；本地 `node --test` 被 sandbox spawn EPERM 拒绝，改为单进程直跑。
- YCP-02 第一轮宿主自审修复 SigMap 前预算、字符串参数语义、后台异常诊断和发布后通知失败分类；第二轮独立审查修复 CellTypes 前对象/端口预算、宽总线长标识符按位复制、listener 状态、SDK ABI 传播和日志及时 flush。SDK 编译零警告、CTest 2/2（3.42s）；真实 `proc → opt → techmap → abc`、7 RPC/subscribe/SSE、Python 同 pass 全 DTO 对照、失败提取保留旧版本/清 busy、重复 start/stop 及 token 作为 requestId 的日志脱敏全部通过（`dc_runs/ycp02-integration.log`，`run-K6WRd3`）。
- YCP-02 长信号回归通过：65530 字符名称 × 65536 位总线，在子进程 512 MiB 地址空间上限内完成；实测 peak RSS 35388 KiB/579ms（`dc_runs/ycp02-long-signal.log`）。来源在 memfd，无网表落盘。宿主节点签收，继续 YCP-03。
- YCP-03 两轮独立审查修复：声明形状/typed signal 指纹、保留名 2:1 及 1:N/N:M 无重叠分组、共享输出由笛卡尔枚举改星形线性合并；长 ID 逐位索引 intern；CellRef/trace boundary 长 scope 的构建前聚合预算、历史目录聚合缩页及代际游标。核心默认七方法不导入快照层，宿主通过不可变窄 handler 注入扩展。
- 取消实测曾为 292ms（未达 100ms 目标，原证据保留），定位为 DTO 深拷贝及 initializer_list 隐藏复制。修复每 64 values 受检复制、真实移动封装、受检层次分页及 cleanup/取消竞态；最终 Release DTO-copy/在途取消均 0ms（毫秒粒度，非硬实时保证）。源码只读、rvalue候选所有权及 string_view 生命周期由独立 reviewer 复核。
- YCP-03 最终 Release 编译零警告、CTest 3/3（2.23s）、ASan/UBSan 3/3（17.75s）、TSan 3/3（53.04s）。TSan 旧 30s harness 超时原样保留；仅独立 sanitizer 时限分离为 120s，普通 CTest 仍 30s，产品/取消阈值不变。新长名比较器对相同 intern key 跳过重复长字符串比较。日志均为 `dc_runs/ycp03-*-final.log`。
- YCP-03 最终真实集成通过（`dc_runs/ycp03-integration-final.log`、`run-8fVUrS`）：4 模块、同 pass Python 完整 DTO 对照、默认 native-layered IR/SVG、两扩展 codec/Compare、50 路持续混合 graph/trace 与 20 次发布、SSE/淘汰/鉴权/失败保留版本/诊断脱敏、无残留导出。节点签收；继续 YCP-04 真实浏览器和公平性能实验。
- YCP-04 两轮脚本审查修复：清理强杀/异常退出必须判失败、Python 进程树 RSS、实际 pass/16 版保留数/DTO 语义对齐、20 次交错采样 nearest-rank 分位数；压力改为 50 路持续 graph/trace、严格区分 503/特定 socket 拒绝，所有 stdout/stderr 分块含跨块 token 检测。退出阶段错误码静态容器生命周期改 constexpr 数组，独立复核并重编 CTest 3/3。
- YCP-04 真实浏览器退出 0（`dc_runs/ycp04-browser-final.log`，`run-EvOOQ3`）：懒加载/Overview、实际 `u_left/a` 双向 Pin 穿墙、Snapshots rev1/5 SVG+Canvas Compare（Canvas29/94 visible nodes）、真 busy 与真淘汰 stale 保留旧 Compare/相机、真实 Log 详情及 JSONL38 rows/原 stack/request/revision/secret0/sourceFileRequests0。前几轮脚本的 IPC scope、Whole 尚未提交、1.32px pin 点击命中与 Canvas DOM 计数错误均保留原失败并修脚本；未修改产品运行时。已实际查看最终 Canvas 截图。
- YCP-04 公平实验首轮查询 p50 C++152.04/Python308.50ms（-50.72%）；最终同脚本复测123.28/238.19ms（-48.24%），发布127.55/474.28ms。不能签收“稳定≥50%”。首轮发布后进程树 RSS C++298112/Python131428KiB，记录 JSON DTO 保留的内存代价。两轮各1024单元/16保留版/20交错样本/退出0，原始数据 `benchmark-jgV210`、`benchmark-68KBCl`。功能节点签收，性能目标保留为未稳定达标项；详见独立执行记录。
- YCP-05 两轮文档/代码一致性检视完成：移植主要替换DB提取器/宿主入口仅覆盖同等网表和历史子集，真正STA需另外接入timing/上下文/能力；明确ABI、只读锁/退出、JSON与in-flight预算、取消测量、错误矩阵、GNUstdbuf/Tcl等可选验收依赖。保留无through/精确pin-state/内部跨层trace等当前边界。
- YCP-05 按README在全新 `dc_runs/readme_core` 构建，YOSYS_CONFIG/INCLUDE_DIR均空，零编译警告、CTest3/3（7.00s）；最终架构552/1524零违规，文档1502 links/missing0；手工核对含example README的23个本地相对链接。最终计划、迁移README和独立执行报告同步实测/例外，全部源码默认运行时与发布输入无侵入。保留并未stage用户新增QA/bugfix/frontend计划和qa_scenario目录；无推送。
- 提交后核对：YCP-05 `61c1fbfc`；新增执行记录入口链接后最终 docs1503/missing0（退出0），`git diff --check c6e20855 HEAD`通过，src/native/tools/vendor/package.json差异为空；工作区只剩用户未跟踪文件。清理本轮本地传输tar，保留小截图，完整构建和日志仍在远端。计数收口作为第二遍提交后审计修正。
- 2026-12-12 YPF-00启动：用户要求两项例外真正收口、不放宽阈值。读取约束/原时限/原性能路径，建立受控计划与新远端隔离目录；基线5523b2ed，SSH可用，负载约112/96CPU。并行分工 Overview 准备索引定位、C++真实DTO分段profile及公平稳定复验设计。当前静态定位不替代原样基线；原失败/所有新失败均保留。
- YPF-00实测：新隔离5523 Release构建成功，原fair benchmark-aJkPC9查询p50 C++131.97/Python234.61ms（43.75%改善），原Overview同文件仍失败；真实Cpp DTO分段profile scoped copy23.53/Handle24.57/Dump32.06/释放12.42/HTTP不含clientparse88.02ms，16版/20样本均保留原始JSON。选共用生命周期的snapshot-pinned投影编码消除约36ms复制/释放，不变DTO/预算/原始异常/取消；Overview静态+CPU profile证明全信号query准备主耗时。
- YPF-00并发保护：发现外部chat正在修改Overview、Python adapter、日志与operator等文件，非本chat改动；已读app活跃chat列表核实并异步请用户协调。本chat只读审外部Overview patch，不覆盖/暂存；C++独立继续。专用fixture捕获scratch脚本路径错已纠正，原基线实现未改。
- YPF-00两轮检视收口：原阈值/完整HTTP→JSONparse/同样本与16版/5轮无重试口径经独立第二轮确认；Handle profile包含copy，不叠加24.57与23.53ms。远端docs1505/missing0。用户明确等另一chat提交Overview后由本chat继续验收；外部候选只读SHA590bd9b0、8次cold3.13–26.06ms，隔离重定向imports的focused11/11，不当成干净已提交产品验收。基线节点签收，C++投影编码实施中。
- YPF-02两轮检视/实施收口：HandleEncoded与旧Handle共享HandleRequest/Dispatch、登记/取消/诊断；full graph snapshot-pinned投影直接复用完整JSON预算编码，不新增缓存/COW，encoding期间原ID与token继续有效，失败只Provider owner一次原exception。新增等价/四预算/scope/淘汰/取消回归。Release4/4(3.76s)、ASAN/UBSAN4/4(26.28s)、TSAN4/4(79.06s)、真实integration及完整浏览器run-dCzc0g均通过，zero warnings；Pin/Compare/busy/stale/JSONL38rows/secret0。profile socket88.02→35.89ms、HandleEncoded34.92ms；未省完整编码或clientparse验收成本。候选freeze交严格5轮，只有全部>50%才完成YPF03。
- YPF-03严格5轮连续验收全部PASS/退出0，无重试或筛样：p50改善59.6526/61.4137/58.0102/59.0233/66.4418%。汇总repetitions-zHQCTd，原始2SpuE9/JvQDyx/lvaSv4/wF7k7t/fQAGWk全部20样本/16版/FIFO/完整DTO对照/HTTP→clientparse/干净退出；两位reviewer独立重算样本和SHA通过。load112.17–114.13/96CPU；同目录同3215223bytes载荷下CPP RSS近似不变，无缓存，仍高于Python。新增总报告保留首轮历史例外；Overview继续按用户要求待另一chat提交后正式签收。
- YPF-04最终集成准备：外部Python候选修正混合自指alias，隔离7例有4例C++ assigns不等、其它字段严格一致。仅修C++ extractor连续非identity分段；两轮检视补原JSON精确预扣防长名放大及跨块token检查。alias_build零警告/CTest4/4，7例完整DTO均通过；首跑autoidx脚本失败保留，改双方每例独立宿主。512MiB smoke验证2048合法run和超大拒绝/原异常1/旧revision保留（peak168072KiB），原long-signal smoke通过。冻结五轮SO未动；最终新Python基线五轮与Overview正式验收仍等外部提交。原计划through能力表错误已修正，历史失败记录保留并链接后续状态。
- YPF-01/04提交后复验：用户两次明确等对方提交，本chat未接手外部变更。Overview75f26328/Python alias dfd1d50c现均已提交，完整基线32729e20归档到新远端yosys_cpp_integrated_verify_20261212_32729e20。原focused18/18；双轮review去掉无效option重复、补4098-bit真实compact/2049去重/冻结源不变后19/19。完整npm3559 PASS/0 FAIL/1平台SKIP（74.04s），原50ms在全套通过；架构553/1528零违规，docs1545/missing0。新Py import闭包5文件均加strict5指纹守卫，原benchmark SHA/工作负载/门限不变；final5/实际CPP浏览器/mapped/benchmark继续进行。Windows既有新包564个前端文件字节一致、ELKlicense hash相等，未重复本机重构建。
- YPF-04冻结b6eb5ab4复验：Release零warning/CTest4/4(1.23s)、已提交Python默认oracle7/7、两预算smoke、完整CPP浏览器run-Wb9IMA（Canvas29/42nodes/LogJSONL36行/secret0/sourceFileRequests0）全部通过。Overview实际失败日志浏览器通过；原mapped单轮47/47/0违规/45s，三规模benchmark全部routed。随后完整quiet5 repetitions-5JftgO仅2/5达标（53.96/52.33/47.14/48.33/48.23%），exit1，原样保留全部20样本/干净退出/负载与SHA；不以旧zHQCTd或平均值签收。继续YPF06共享Quote优化，默认预算/取消/原字节语义不变。
- 用户指出既有47设计三阶段门禁被本轮遗漏。已读取2026-12-08/09报告，确认141输入/282 Bus-Bits严格profiles；新增YPF05在b6源码复用旧manifest 0b800592…3ba2e86，校验全部RTL/网表/JSON/库/工具SHA，不改45s/strict/noFallback、不过滤/重试，执行结果独立报告；旧47/47不冒充完整矩阵。性能正式五轮等矩阵进程退出后再开。
- YPF-05两轮补验完成：b6完整282/282（663.29s/max21548ms）；外部6处runtime提交后在干净产品源码2ae59310重跑282/282（681.74s/max23247ms），各阶段94/各模式141、全部routed/零违规、原45s、全部通过禁止fallback断言。两位reviewer及root核对原始JSON的唯一组合、worker退出/超时与manifest SHA；JSON没有fallback计数字段，不虚构fallbackCount。2ae完整单测3574 PASS/0 FAIL/1平台SKIP，Overview19/19含原50ms，架构/文档/真实失败日志浏览器通过。README明确旧mapped47入口与完整282入口；后续并行frontend变更不包含在冻结产品验收点内。
- YPF-06候选6fe90843完成bulk Quote/core-only inline visibility优化，两轮检视、Release/ASan/UBSan/TSan各4/4、302 SDK导出与RTTI/vtable保留、默认Py oracle7/7及实际宿主通过。真实浏览器首跑RPC观测门失败但UI已Ready；保留run-A0hzxB并新增YPF07修observer，未放宽原时限/正反向断言。正式新5轮固定86a9ba6f…a5c4插件及原benchmark，所有自有远端测试退出后开始，结果待签收。
- YPF-04/06正式新五轮repetitions-wHpFjE完成5/5 PASS/exit0：50.243733/53.974782/55.123847/54.161251/51.632706%，最小裕量0.243733个百分点（0.258228ms）。每轮双方query/pub各20原样本、1024cells/16真实版、nearest-rank、全部输入/源码/二进制指纹和clean退出经两位reviewer及root独立重算；96CPU/load2.02–3.06。CPP RSS无优势，不覆盖旧失败，不宣称任意设计/环境保证。
- YPF-07两轮审查/修复/复测/提交：36e0f3cc先固定CDP scope/终态/原异常15focused；实际UI暴露literal Ready误判与清理前CDP取消事实，run-X4ECB2/uXjU38/wdGC8h全部保留。613275d7增加同一原reader自然EOF和真实envelope小摘要，不clone/tee/额外read/RPC，不把CDP取消改成功；修5000字符ID日志截断、恶意getter/cycle预算、cancel伪done、same-ID scope/错误码0隔离。原生14项两遍、联合32项两遍通过；完整真实browser HNfuFa/ry7aL7（提交后）均exit0，Pin/Compare29-42nodes/busy-stale旧图/JSONL39/secret0/source0/hostclean通过。Root查看最终Canvas/Overview并与独立reviewer核对原始证据，5测试文件sha匹配613提交；旧VM mock13/14失败也保留。两项例外按原门槛签收，产品门禁冻结2ae，后续并行frontend由其任务单独验收。
- 最终第二遍文档审计：完整docs1556 links/missing0，示例README独立9 links/missing0，git diff--check通过；原benchmark/5Py/86a9插件/613五测试文件前后指纹未变，原始JSON的同ID/EOF/errorcode及取消状态再次由root独立核对。远端dc_runs/final-closeout-audit.json汇总冻结点与结果，全部生成物/原日志不纳入Git；仅本任务明确路径提交，无推送。

# 2026-12-12 将三阶段矩阵纳入永久验证流程

- 用户要求无需每次对话提醒282项。常规`test:mapped-cases`自动串行47严格mapped及完整`--full`矩阵；正式`test:release`新增必需netlist_stages，普通npm test继续无需外部数据。AGENTS/排障路由/README/发布说明同步门禁与缺数据失败规则。
- 统一manifest定位CLI→env→检出默认→用户项目资产池；mfs-remote已一次注册既有0b800592…3ba2e86数据。每轮pin原始manifest小快照，全部workers使用同一份；不复制大数据、不自动重综合/下载、不过滤case或改变原45s。完整证据逐282唯一tuple/141索引/真实47 IDs、byStage/byMode及worker scope/退出/零违规验证后生成portable摘要。
- 两轮只读检视修复自报47假名+自算digest、receipt inputs SHA未关联两漏洞，并补原worker JSON异常cause/当前pinned scope日志。stage focused最终18/18、release policy7/7通过；远端冻结0d3c0c3e运行时代码加本任务流程工具，完整单测3714 PASS/0 FAIL/1平台SKIP(82.41s)。首次组合门禁在`verification_stage_gate_20261212`执行中，结果另记；未纳入活跃的bus/inspector WIP。
- `82f89938` 提交后核对了组合命令和发布要求。远端 `verification_stage_gate_20261212/dc_runs/combined-gate-1.log` 已见 47/47、零违规和自动进入三阶段矩阵，最后读到 `sop_004/mapped bus`。之后 SSH 连接超时，尚未核实该轮最终退出码及 282 项报告。单独复验 6 项入口和报告校验通过，两个历史完整报告均被新发布规则拒绝，未用旧结果代替本轮验收。

## 2026-12-12 复核 Yosys 进程内插件

- 复核 `82f89938` 的计划、实现和验收证据，详见[迁移前复核](yosys_cpp_plugin_execution_2026_12.md#迁移前复核)。首遍核对分层、接口及错误路径，在独立目录构建并跑真实宿主和浏览器，复现 stderr 管道阻塞停止。第二遍核对内存、分页、无路径投影及自动验收判据，复算历史性能和三阶段报告。修正迁移手册中重复执行矩阵的旧命令，未修改产品代码、插件或验收阈值。

## 2026-12-12 修复 Yosys 插件并补验

- SSH 恢复后取回 `verification_stage_gate_20261212/dc_runs/netlist_stages_report.json`。按当前发布检查逐个验证 282 个唯一组合，每阶段 94 项、每种模式 141 项，最长 22,520 ms，零违规。前段严格 mapped 为 47/47。未取回原会话退出码，单独记录报告复核结果。
- 五项修复按节点检视两遍并复测。路径投影 `f32970ec`，诊断管道 `44e1373b`，连接预扣 `8d96d679`，层次分页与 UTF-16 游标 `c5254813`。取消与锁度量 `8a648b3e`，并发、旧 timing 与真实浏览器 `5aeb43dc`，sanitizer 和监听器故障回归 `d8112929`，进程参数脱敏 `d56e4c6a`，目录索引 `d94f25b7`，新快照面板断线和重试控件 `ecab0ccd`。
- 原 10 µs、100 ms、30/120 秒、45,000 ms 和连续五轮严格 >50% 门槛不变。最新工作台单测 3,765 通过、0 失败、1 跳过。最终插件四种配置各两轮 CTest 6/6，真实浏览器两轮通过，五轮查询 p50 降幅 66.27%–71.84%。远端满载时严格 mapped 和阶段矩阵出现超时。Windows 隔离检出用同一批资产和原命令通过 47/47 与 282/282，已核验两个清单除文件路径外完全一致。保留满管道、检测工具、时限失败与复验环境差异，见[修复记录](yosys_cpp_plugin_execution_2026_12.md#迁移前修复与复验)。

## 2026-12-12 降低 Yosys 插件快照内存

- `1b7bf0b1` 在相邻快照之间共享内容完全相同的只读数组，保留各版完整字节计费、FIFO、在途读和取消语义。`95bdbfff` 在原连续五轮判据上增加预热后和发布后两次严格 RSS 比较。`e43af35e` 让真实浏览器同时验证不可用的路径层级、黑盒部分结果和 JSONL。
- 最终二进制连续两批五轮，查询 p50 降幅 64.86%–69.46%，各轮两次进程树 RSS 比同轮 Python 低 50.22%–55.51%。四种配置各两遍 CTest 6/6，两次真实宿主和浏览器通过。保留服务器饱和时的原始超时及分环境复验，详见[执行与验收记录](yosys_cpp_plugin_execution_2026_12.md#快照共享与内存验收)。
- 远端最终标准 `npm test` 为 3,809 通过、0 失败、1 平台跳过，Overview 专项 19/19。独立时序标注测试仍有 569 ms 超过 500 ms 的记录，未改动该产品路径。Windows 隔离复验严格 mapped 47/47、完整三阶段 282/282。

## 2026-12-12 Shell 与百万门协作

- 22:46 LS-01、02 开始。当前另一个工作在原目录做 Yosys 在线场景。以 e9315415 独立检出，测试根为 mfs-remote 的 /home/wzh/my_code/netlistGraphBuilder/large_shell_1m_1212。保留不修改的基线和单独的集成快照。首轮检查 Node 24.16.0，96 核，负载约 99。目标为可复查的计数、哈希和 Shell 到绘制的原始样本，缺少外部语料时单独报错，不能用代理替代真实结果。
- 23:11 基线数据见[实验记录](../experiments/baseline.md)。第一轮集成单测 3821 通过、1 平台跳过，三端协议和新主题均做专项验证。远端负载超过 110，原 45 秒限制下多个 mapped 设计超时，独立 Windows 工作树仅临时接收哈希校验后的同一套输入复验。Windows 离线打包需要本机工具链。真实 netcard 已索引，bp_quad 正在以服务器上的 ORFS 衍生目录综合。代理的首轮手势和路径延迟超标，继续排查。
- 23:23 mfs-remote 的 96 个逻辑核经 3 秒采样，绝大多数空闲为 0%。Windows 验证包另跑真实 Tcl、Chrome 和相同的代理测试，记录所属平台，保留 Linux 原始结果。独立分支已快进到另一个工作的 89099262，重叠 8 个文件中 7 个自动合并。Provider 结果复用保留按方法检查的 WeakMap，合并双方测试。强制重编译 Native 后三端协议 63/63，HTTP 异常及 SSE 客户端专项 4/4，Tcl 事件专项 4/4。
- 23:50 已在独立分支对齐 Yosys QA 的 89099262，完整单测 3,835 通过、1 平台跳过，三端协议 63/63。Windows 原上限下严格 47/47、完整矩阵 282/282 和四组大图动态测试通过。服务器动态性能、mapped 超时及 Native 构建时限仍有失败。真实网表连续三轮共六次，五次整体通过，bp_quad 一次提交耗时 31.17 毫秒。未合入，详见[实测与未通过项](large_shell_1m_2026_12.md)。

## 2026-12-13 Shell 与百万门协作两轮检视

- 修复过期授权与回执、深层模块刷新、跨来源分页、搜索关闭取消、忙态时序与断连诊断。两轮定向单测分别通过 113 和 126 项，三端协议 63/63。全量复跑 3,851 通过、0 失败、1 平台跳过，保留前一次时序标注 518 毫秒超限记录。
- Windows 四组动态测试及 Linux 两份真实网表回放通过。Linux 真实 Yosys 功能检查通过，手势帧间隔 P95 为 111.2 毫秒，超过 20 毫秒，S4 仍未通过。独立分支未合入。详见[两轮检视和复测](large_shell_1m_2026_12.md)。

### 对 3e1197ce 的追加复检

- 先复现并修复深层目录查询失效、转义名丢失、响应预算、过期中断与客户端等待问题。第二轮覆盖授权回包延迟或丢失、订阅重建、Compare 时序失效、异常消息及回放连接收尾。
- 三端协议连续两遍 63/63，诊断各 56 项匹配。首遍时序标注 514 毫秒超限，原门槛全量重跑 3,864 通过、0 失败、1 平台跳过。Windows 四组动态场景与 Linux 两份真实网表通过。Linux 真实 Yosys 忙态帧间隔 P95 为 91 毫秒，仍未达标。详见[复检实测](large_shell_1m_2026_12.md)。
