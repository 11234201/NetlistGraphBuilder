# 服务器文件 IR 改造复验记录

**结论**　服务器读取的文件在服务器解析，浏览器本地输入留在页面。正式自动验收 24 组通过，本地和 SSH 的多页隔离通过。2026-12-23 补测了真实 VS Code Remote-SSH 转发和正式离线包恢复，33 项均已实测通过。该提交的交付验收已完成，尚未对外发布。

候选提交 `610b70f14b5dd5f0d49e3c814b8e138b1b5c7616`，调研基线 `05171af4`。沿用仓库版本 v1.10.6，未覆盖已有发行包。源码 Node 入口保持 `./ngb` 和 `bash ngb`。Python 服务须有配套的 `ngb-file-ir/2`，离线交付方法见[分发说明](../guide/server_file_ir_distribution.md)。

## 候选版发布说明

通过 VS Code Remote-SSH 或其他端口转发访问服务时，命令中的文件路径由服务器解析。工作台只把文件描述、进度、受限诊断和 IR 帧交给获得授权的页面。各页面独立处理 Single 和 Compare 的文档组装、库绑定、分析、布局与渲染。选择浏览器本地文件、拖放或粘贴继续在浏览器处理。服务器来源只存可重新授权的引用，无法验证时需重选。服务端导入与页面连接分别授权，失效后不退回到传原文。

依赖完整源文件的操作对服务器来源不可用。需要原文时请在浏览器选择本地文件。恢复 Session 时，原页面须能向原服务重新授权并核验文件身份。服务重启、文件变更或授权过期时请重新选择。Liberty 与临时导入的 Timing 需重新加载。详见[架构](../ARCHITECTURE.md)、[导入指南](../guide/02-import-and-libraries.md)和[远程工作台](../guide/08-remote-workbench-and-eda.md)。

Linux 源码可用 Node.js 18+ 启动。只有 Python 的 Linux x86-64 环境使用含解析器的离线源码包，Windows 使用完整 ZIP。Python 宿主缺少解析器或协议不匹配时会在服务发出 `ready` 前退出。升级或回退请将整包解压至新目录，再启动并重新配对。

遇到 `WAIT_TIMEOUT` 先检查 `jobStatus`。若为 `executing`，沿用原请求号执行 `job status <id>` 或 `job wait <id>`。大库也可提前使用 `liberty load <path> --async`。直接重提新请求会产生另一项任务。多页配对先用 `pages` 和 `use <page>` 选中目标。升级后刷新旧页面。

## 复查中发现的问题

- `32ac4a1e` 的首次门禁 `release-jWL63V` 中，Golden 来源冲突正确拒绝，但日志把中间步骤当成命令。另有 ELF 客户端在进程已结束时写空字符串触发断管，未消费的测试任务影响后续断言。保留失败记录，停止过时轮次。`60a9447a` 保留最初的异常和操作，关联真实命令。仅传参的测试进程从启动起就收到 EOF，实际有输入时检查各管道、进程退出和回执。两轮协议复测 69/69，真实 Yosys 工作流 5/5。
- 再审查错误回执时发现非法 Timing 指令可被整行回显。将无效的指令、数值、单位、配置键值和 Golden 版本改为只保留错误类型及可用位置。Python 和 ELF 的诊断白名单可保留顶层行列号。`60a9447a` 的轮次 `release-yesUrc` 也随候选更新停止。`05f96733` 首次运行 `release-rwuuNl` 时 Yosys 退出等待超时，停止该轮，未调宽时限或减少测试，在同一干净检出重跑。
- Windows ZIP 首次使用旧解压命令时没有得到解压目录。测试已改为调用 .NET 的 ZIP 解压并在失败时停止，核对根目录、程序、构建清单、许可和摘要。首次开发包在无系统 Python、Node 的路径下执行 Tcl 和双页测试。缺失或错误版本解析器阻止启动，运行中移走解析器后服务器导入失败，之前打开的文档不变，本地选择器仍可用。恢复解析器后导入成功。
- `05f96733` 在 `release-E5tsCe` 完成了 24 组门禁，但审查发现新页能在识别出旧版启动清单前收到旧服务的正文。`dcaeef95` 将无凭据页面改为只请求 `/__ngb_startup_target__.json`，旧服务返回 403 或 404 时不读正文，不请求旧 URL。三个后端同时保留了旧页面安全探测所需的清单版本标记。修复容量脚本未协商 `fileIr:1` 的问题，单件和批次均走实际导入预检。增强了分片、转义、Base64、控制报文与两个启动入口的检测，包含故意注入标记的正控。
- P0 的多成员 gzip 差异仍可在 Node 24 复现。`dcaeef95` 的 `release-D98AQj` 在 12 组 IR 验证通过后由新版取代，同时停止旧容量实验。`1de89a80` 在 Node 读取端使用 zlib 单次流式解压，核对 gzip 可选头、实际压缩长度、CRC32 和 ISIZE。多成员、尾随填充、截断、校验错误不得替换活动库。Node 18 兼容校验分支在 Node 24 的隔离副本单独验证，未实测 Node 18。两种源码服务新增完成后 600 秒和 600 秒再加 1 毫秒的回执留存检查。
- `1de89a80` 的 `release-pt00TG` 通过真实浏览器的 12 组 IR 验证后有一个单测失败。释放诊断的模拟请求没有 `request.frame()`，因此将合法的取消帧错计成不可读。保留失败报告，停止已被取代的轮次。`7f472d2b` 仅给 `tests/unit/release_diagnostics.test.js` 中的请求补同一浏览器帧。原断言和门槛不变，聚焦验证 9/9。随后重新运行完整门禁。
- `7f472d2b` 的 `release-bot6V1` 在 Python AIG 换页时出现一次不可读的响应。单独重跑五次复现两次。浏览器导航后才取 `context-update` 响应可能已经取不到内容。`20da6124` 在测试中先检查响应再交给页面，请求不重发也不跟随重定向。仍然要求每条响应可读。生产代码同时补充日志中的原始输入序号，保留原错误和操作阶段。补验时旧 ELF 内嵌了上一版页面，因缺序号被新断言检出。本次从干净提交重新构建全部嵌入资源。
- `20da6124` 第一次正式验收 `release-V7zQYe` 中 Python AIG 页的工作线程尚在取得静态 JS，重新建立视图时三次断管。原文、上传、泄漏与不可读计数均为 0，告警使该组失败。保留失败记录。同一提交再测 `release-xXOc9D` 时 12 项均通过，因以下启动缺陷停止后续步骤。新的 AIG 检查在导入本地 BLIF、附加 Level 后先确认结构分析完成再操作，未放宽诊断阈值。
- AC-22 补验定位到两处错误。第一处是指定 `--focus` 后，被选中的实例可见，但导航自己取代了启动任务，导致 `ngb-startup-ready` 没有发出。第二处是启动被本地文件取代时，首次工作轮询在本地文件读完前取走预置命令，`module open latest` 误报 `MODULE_NOT_FOUND`。证据在 `p5g/dc_runs/ac22_timing_bupzMCZG/` 下的 `run_RrjA46` 和 `race_GxqTDa`。增加焦点断言后的客户端连接旧版 Node、Python、ELF 时也均检出了第一处错误，见客户端 `p5g/ATTACHMENT.log`。
- `610b70f1` 让模块选择、实例路径和聚焦复用启动请求。首个普通轮询等前台工作提交、失败或取消，换页时清理监听器，取消通道独立运行。聚焦、启动、活动管理和远程命令共 70 项单测通过。替代测试的正常和延迟读取都取得正确文档，预置命令只在新文档可用后执行。CMake 探测临时生成的 `-` 文件被源码打包的干净检出检查拒绝，保存为 `p5h/dc_runs/compat-release/cxx-detect-stdlib.ii` 后重跑源码包测试。未更改任何检出检查。

## 证据位置

Linux 证据根目录是 mfs-remote 上的 `/home/wzh/my_code/netlistGraphBuilder/ir_stages_0XZKPEnU`。`p5h/` 对应最终候选，`p5g/` 对应 `20da6124`，`p5f/` 对应 `7f472d2b`，`p5e/` 对应 `1de89a80`。从 p5e 到 p5f 只改了测试请求。从 p5f 到 p5g 的产品变化仅涉及诊断序号。补验按实际运行的提交列示。`日志/` 表示该根目录的 `dc_runs/ir/`。SSH 证据在 Windows 工作区的 `dc_runs/ssh_acceptance_0XZKPEnU/p5h/`，历次补测在相邻目录。Windows 包验证输出位于 `dc_runs/ir_stages_0XZKPEnU/`。原始输入、浏览器抓包、敏感授权和大产物不提交。

## 大库与大网表

实写合成 Liberty 共 1,395,864,372 字节，含大量可丢弃数值和两个 cell。源文件未进入浏览器，服务器端接口提取保留 254 字节。页面得到模型，校验 `ODD`、`TAIL` 及末尾 `TAIL.R = X ^ Y`。以下测量仅针对已列样本。未使用用户的私有工艺库。


### 同机新旧交替

Linux x86-64，Xeon Gold 6248R，Node 24.16.0，Chrome 146.0.7680.164。使用 [P1 原文对照路径](server_file_ir_p1_2026_12.md)，旧模式只在隔离检出运行。每种宿主各跑三组对照与候选交替测试。相同实写源文件、初始网表和旧库，不清空操作系统缓存。同机有其他任务。0 和 35 表示每个数据请求增加的毫秒数。`p5h/dc_runs/ir/perf0/` 和 `perf/` 下 `node_old`、`elf_old` 为对照，`node`、`elf` 为候选。按 `complete-source` 请求号计算，先前取消试验的请求单独记录。

| 宿主和延迟 | 最终回执三次耗时 s | 中位数 s | 首次超时次数 | 请求数 | 响应体 / 双向 B | 结果帧编码 / 解码 B |
|---|---|---:|---:|---:|---|---|
| Node 对照 0 | 63.421、65.114、65.906 | 65.114 | 0 | 1,332 | 12,192,344 / 13,581,886 | 无 |
| Node IR 0 | 4.476、7.036、4.912 | 4.912 | 0 | 9 | 1,399 / 10,469 | 742 / 3,352 |
| ELF 对照 0 | 65.390、60.319、59.437 | 60.319 | 0 | 1,332 | 1,861,212,257 / 1,862,445,954 | 无 |
| ELF IR 0 | 56.083、55.104、55.374 | 55.374 | 0 | 110 | 12,308 / 112,300 | 3,348 / 3,348 |
| Node 对照 35 | 118.415、120.727、117.627 | 118.415 | 3 | 1,332 | 12,192,344 / 13,581,886 | 无 |
| Node IR 35 | 4.866、13.079、5.001 | 5.001 | 0 | 9 | 1,397 / 10,467 | 740 / 3,351 |
| ELF 对照 35 | 127.589、140.339、118.186 | 127.589 | 3 | 1,332 | 1,861,212,257 / 1,862,445,954 | 无 |
| ELF IR 35 | 58.310、55.955、57.313 | 57.313 | 0 | 106 | 11,978 / 108,334 | 3,348 / 3,348 |

请求数与流量是三轮中位数，覆盖完整导入数据请求，含进度。双向值计入头部。控制报文另测。旧路径每次发出 1,332 个原文块请求。新路径每次均为 0 个原文请求、1 个结果帧。35 ms 下 Node 和 ELF 都达到该样本响应体小于 1 MiB、端到端中位数低于 90 秒的目标。各轮另测 1 秒等待后取消并保留原库。

| 宿主和延迟 | 宿主 / 解析器 / 浏览器 CPU 秒 | 宿主 / 解析器 / 浏览器 RSS B | 菜单 / 取消 ms | 长任务数 / 最长 ms |
|---|---|---|---|---|
| Node 对照 0 | 45.99 / — / 75.17 | 185,303,040 / — / 1,038,598,144 | 149 / 513 | 0 / 0 |
| Node IR 0 | 5.07 / — / 0.84 | 203,276,288 / — / 777,478,144 | 137 / 410 | 0 / 0 |
| ELF 对照 0 | 29.67 / — / 72.50 | 70,443,008 / — / 1,043,808,256 | 197 / 159 | 1 / 60 |
| ELF IR 0 | 1.91 / 54.45 / 7.01 | 10,223,616 / 7,077,888 / 779,722,752 | 123 / 198 | 0 / 0 |
| Node 对照 35 | 53.96 / — / 88.58 | 138,805,248 / — / 1,013,444,608 | 156 / 640 | 1 / 183 |
| Node IR 35 | 5.20 / — / 0.81 | 191,987,712 / — / 768,950,272 | 126 / 419 | 0 / 0 |
| ELF 对照 35 | 30.97 / — / 90.44 | 77,864,960 / — / 1,028,931,584 | 157 / 267 | 3 / 179 |
| ELF IR 35 | 2.03 / 56.68 / 7.71 | 9,388,032 / 7,077,888 / 767,275,008 | 126 / 208 | 0 / 0 |

CPU 和交互取中位数，长任务数为合计，RSS 是每秒采样的最大值，含共享页。对照由浏览器解析，Node 候选宿主包含 Worker，ELF 候选的解析器独立计数。控制台测得的响应长度会因宿主压缩方式而异。

### 流量和分段

`p5h/dc_runs/ir/control/` 独立的 35 ms 单轮实验中，首次等待设为 1 秒，中途没有重新提交。下表将浏览器端在计时窗口内完成的工作台 HTTP 请求按用途拆开，单位为双向字节，含头部。轮询含两个通道。启动页面、命令行与后台之间的通信以及 SSH 本身的开销另计，不包含在下列观察值中。候选各收到一个完整结果帧，重取 0 次。

| 运行方式 | 数据请求 | 轮询 | 心跳 | 输入描述、授权和确认共计 |
|---|---:|---:|---:|---:|
| Node 对照 | 13,581,886 | 26,113 | 10,384 | 4,142 |
| Node IR | 10,469 | 3,370 | 0 | 4,169 |
| ELF 对照 | 1,862,445,954 | 23,721 | 10,224 | 3,862 |
| ELF IR | 106,352 | 11,131 | 4,260 | 3,889 |

在 `p5e/dc_runs/ir/timing/` 另从提交导出计时副本，仅在该目录加观测点。`日志/p5ephases.log` 的 35 ms 样本使用 1 秒短等待，继续查询原任务。表中为同机时间戳的相邻差值，传输列含宿主和页面调度。该次单独构建的 ELF 仅用于拆分时间，独立于无插桩中位数。读入和建模的界面是完成提取。各段不含进程启动和等待下一次状态查询。

| 宿主 | 读取和接口提取 ms | 建模 ms | 编码到首帧 ms | 帧到浏览器 ms | 页面绑定 ms | 刷新 ms |
|---|---:|---:|---:|---:|---:|---:|
| Node | 4,039.6 | 5.0 | 1.9 | 4.1 | 6.4 | 33.7 |
| ELF | 52,055.0 | 1.9 | 1.8 | 7.2 | 2.9 | 30.1 |

### 真实 SSH

Windows Chrome 159.0.8154.110 通过 SSH 端口转发访问同一个 mfs-remote 服务，每轮用同一浏览器上下文的两页，未另加延迟。每轮大库完整性检查覆盖首尾 cell 和末尾函数。下表的响应体按数据请求统计，包括进度。每次交付 1 帧，原文请求、本地正文上传和页面错误均为 0。

| 入口与宿主 | 报告目录或文件 | 最终回执 s | 响应体 B | 首次等待 |
|---|---|---:|---:|---|
| Node `liberty load` | `remote_liberty_ir_fRGLhm` | 5.629 | 1,480 | 提交 |
| Node `files import` | 同上 | 5.332 | 1,479 | 主动设为 1 秒，1.641 秒收到 `WAIT_TIMEOUT / executing`，沿用原请求号 |
| Node Open from server | 同上 | 4.415 | 1,400 | 提交 |
| Node 双页并发 | `remote_liberty_ir_BkuHWt` | 4.969 | 1,398 | 提交 |
| Python 双页并发 | `remote_liberty_ir_9nLIvy` | 55.128 | 9,284 | 提交 |
| ELF 双页并发 | `remote_liberty_ir_o3vxWN` | 56.693 | 12,226 | 提交 |

- `interactive.log` 使用 Windows 端真实 `ssh -tt` 和远端交互提示符，明确选择 Node。`./ngb` 的异步加载与 `files import` 用时 4.552 和 4.286 秒，`bash ngb` 用时 5.094 和 10.153 秒。两次启动都先查原请求状态，再等待确认。另一页未加载该库。
- `remote_liberty_ir_a1F722` 使用生成的 2,048 cell 密集库与 32,768 实例网表。库收到 18 帧，帧响应共 115,918 B。网表收到 283 帧，帧响应共 1,927,933 B。Search-first 可以查到 `gate_32767`。这组数据不能用来推算具体 PDK 的压缩率。
- [P4](server_file_ir_p4_2026_12.md) 的繁忙时段仍出现 Python 首次等待超时，原请求 138.614 秒后提交成功。解析器工作量、主机负载和最终 IR 大小都会影响耗时。保持默认等待 90 秒，不能据此保证任意实际工艺库都在首次等待内完成。

## 专项验证与复查边界

以下补验均使用独立目录和受控输入。测试时增加的计数、暂停点、模拟故障仅用于隔离副本。正式门禁运行原提交。

| 编号 | 场景和判定 | 证据 |
|---|---|---|
| AC-04 | 普通单件 16 MiB 和批次 24 MiB，接口 64 MiB，原件与展开各 16 GiB，逐项测上限减一、等限和超一。原件由复用数据块送入实际读取与提取链路。gzip 用 74,967,206 B 实际展开 17,179,869,184 B。没有落盘 16 GiB 的原件 | `p5e/dc_runs/ir/capacity/` 的 `files.json` 及 `raw*`、`gzip*`、`retained*` |
| AC-04、08 | 10 万 cell 的结果约 104.8 MB，共 751 帧。Linux Node 同时四件的 RSS 峰值为 3,545,116,672 B，第五件被拒。累计 268,204,955 B 后下一帧超额，整份结果不发布。IR 可能比原件大，RSS 包含 JS 堆以外的运行时开销 | 同目录 `full.json`、`max-concurrent.json`、`wire.json` 和 [P0 预算](server_file_ir_p0_review_2026_12.md) |
| AC-06、11 | Node 和 Chrome 实测 41/41。30 个服务器阶段覆盖七类文件及 12 条命令，浏览器原文解析 0。27 次 Worker、26 次文件解析，其中一件坏 gzip 在解析前拒绝。10 个本地阶段各在浏览器解析一次，服务器文件解析和非 GET 请求为 0。另测内置样例。三份启动输入各解析一次，刷新再次取帧。分别丢弃首次取帧和确认，重取结果相同，未重复解析。Single 与 Compare 加卸库及配置优先级正确，网表未重解析。7 份 Session v3 和 4 份 Single Golden v5 不含库模型标记 | `p5e/dc_runs/ac06_calls_nXdeILqT/run_NoeRAY/acceptance.json` |
| AC-09 | Node 上在排队、送达、解析第二个 cell、编码、传输第 1/8 帧和提交前分别暂停。40 ms 等待超时后沿用原请求完成或取消，共 12/12。执行中使用 `liberty cancel`，确认旧库和另两页操作不受影响 | `p5e/dc_runs/ac09_1de89a80/attempt_tTlBfT/report.json` |
| AC-12、29 | Python 与真实 Chrome 共 5/5。语法错误定位到第 2 行第 9 列，另测截断 gzip、67,108,865 B 接口、解析子进程异常退出。各有一条归属正确的页面错误和一条服务错误。Log 与 43 行 JSONL 的 4 条错误逐项匹配，含 `fileIndex=0`、`phase=import` 和错误对象。第五项将旧末帧延后，新库保留，取消无错误。逐项验证释放、旧授权失效和后续导入。打开日志会改变画布可用区域，核查的是文档、选区和路径 | `p5g/dc_runs/ac12_recovery_XbV1OfEH/attempt_bOGgYr/acceptance.json` |
| AC-15 | 双向下钻两层，追加第三份文件、换单侧、撤销重做、Single 搜索和路径，14 项通过。其中合并、索引和取消的六项注入后历史与选区仍归原侧 | `p5f/dc_runs/ac1517_7f472d2b/ac15_dC0KQd/report.json` |
| AC-17 | Node 真实服务共 9 组，含配额、关闭、重试、重启、改写、跨页、部分缺失及 65,535 / 65,536 / 65,537 字符。相关单测 93 项通过 | 同目录 `ac17_domyMC/report.json` 和 `unit.log` |
| AC-27、28 | Node、ELF、Python 各通过 13 项批次和 15 项本地检查。乱序输入按库、网表、时序、Golden 应用，回执仍按原顺序。覆盖部分失败、补交和取消。服务器能力不可用时，本地文件入口没有访问服务器文件接口，也没有上传正文或模型标记。另验 Provider 10 阶段与 Mapping 11 阶段 | `p5f/dc_runs/ac27_28_Vdxr0y/ac27_28_summary.json` |

性能观察单列。三张配对页并开并启用观测时，65,535 字符本地输入有一次冷启动超过 11 秒的观察窗口。补测到完成为 13.396 秒，双页为 359 ms。未发现上传或跨页改写。单次对比不能确定原因，仍需留意多页冷启动延迟。记录见 `p5f/dc_runs/ac1517_7f472d2b/ac17_1xha8y/report.json`。

### 启动与工作轮询

`p5h/dc_runs/ac22_timing_ihcy0xky/acceptance.json` 记录 Node 15 组、Python 5 组、Tcl 调 ELF 5 组，无 DISPLAY 或 WAYLAND。延迟 190 至 2,062 ms。12 次成功各收到一次就绪事件，7 次错误、5 次本地取代和 1 个普通默认页均未发事件。九次配对启动均先就绪再加入工作台，首次工作轮询包含目标文档和模块。20 个授权均关闭，另一次坏令牌被拒。确认了目标配置、Cell Config、网表、确保设计、Timing、选模块、聚焦的执行顺序。多焦点测试在真实启动清单中注入数组并核对去重，CLI 的 `--focus` 仍接受单值。

另两次真实 HTTP 竞争先扣住启动帧，分别按正常速度和延迟读取 `latest.v`。首轮工作请求带正确的模块和文档。`module open latest` 两次都由排队转为提交。`p5h/dc_runs/ac33_bidirectional_610b70f1/poll_SBuWG4/report.json` 另暂停本地 Worker，确认取消轮询可用、放行后才领取普通工作、期间关页则不领取，对页状态不变。

`tests/e2e/vscode_task_startup.py` 使用仓库的 VS Code 任务定义在 Linux 伪终端测试 Node 和 Python 正常就绪及端口占用。以下补验另行建立了桌面 IDE 的真实远程连接。

### AC-22 补验 · VS Code Remote-SSH

Windows VS Code 1.150.0 的独立扩展测试窗口加载 Remote-SSH 0.128.0，通过 `ssh-remote` 连接 mfs-remote。测试前后都用 `workspace.fs` 读回远端标记。远端使用与客户端提交 `c1c08d4b` 匹配的临时 VS Code Server。由 `vscode.env.asExternalUri` 转发端口，运行两组测试时均核对 `127.0.0.1:45169` 的监听进程为 `Code.exe`。关闭测试窗口后端口释放，隔离的 Server 和配置副本已清理。

按[执行手册 5.1](../plans/server_file_ir_execution_2026_12.md)自动执行。Windows Chrome 159.0.8154.110 通过该转发端口访问远端 Node 服务。交互命令由禁用额外转发的 `ssh -tt` 伪终端驱动，浏览器由 Playwright 驱动。未在 VS Code 集成终端手工键入命令。Windows 证据在 `dc_runs/ir_stages_0XZKPEnU/ide_ac22_IqFCwn/` 的 `probe.jsonl`、`flow-report.json` 和 `startup.json`，远端启动夹具在 `p5h/dc_runs/ide_ac22_IqFCwn/startup_UAY4DQ6E/`。

用 `./ngb` 配对同一浏览器上下文的两页。A 页打开 `probe_ide` 并选中 `first`，两页初始库均为空。各入口独立导入上述 1,395,864,372 B 合成库。下表只统计导入数据响应体，含 7 次进度和 1 帧 IR，不含工作轮询、HTTP 头及 SSH 开销。

| 入口 | 结果 | 响应体合计 | 解码后合计 |
|---|---|---:|---:|
| `liberty load --async` | `job status` 为 `executing`，同一 ID 等待至 `committed` | 1,315 B | 3,927 B |
| `files import --timeout 1000` | 1,079 ms 收到 `WAIT_TIMEOUT / executing`，同一 ID 最终 `committed` | 1,317 B | 3,927 B |
| Open from server | 加载成功，首尾 cell 齐全 | 1,315 B | 3,927 B |

三个入口的 IR 去除来源位置、名称和大小等元数据后与浏览器本地选择的 252 B 样本一致。页面显示两个 cell，首尾推断分别为 NAND 和 XOR。A 页选区保留，B 页始终为零个 cell。原文块请求、本地样本上传、本地选择触发的服务器导入调用、页面异常均为 0。

另以 `bash ngb` 加载启动网表、Cell Config、Timing 和 `--focus gate`。在浏览器延迟首帧 520 ms，非配对授权页、两个配对页和其中一页刷新共四次均无提前工作轮询，各发出一次 `ngb-startup-ready`，模块为 `top`、焦点为 `gate`。三次配对首轮询都在就绪后携带文档 ID 和目标模块。四次启动授权均关闭，附件失败测试核实四份带栈诊断。另一次扣住启动帧，先在浏览器打开 `latest.v` 再放行。旧启动就绪事件为 0，首轮询携带新文档 ID 和模块 `latest`，新图保留。两组服务均正常退出。

## 多页隔离和平台记录

- Linux 三宿主的正式浏览器报告和 Windows 包的独立报告各含常规、网表、附件和 AIG 四个场景。单服务、同站点、同一浏览器上下文，A 和 B 分别同文件并发、不同文档、时序和库、刷新与断开。验证取消 A 时 B 可提交、旧连接和跨页读取失败，错误和迟到帧归原页。以上 16 份证据的原文请求、本地上传、标记泄漏、不可读响应均为 0。下表是按帧统计的已观察响应，包含允许的取消窗口。字节数按审计器解码后长度统计。

| 部署 | 输入 / 恢复 / 启动帧 | 响应字节 |
|---|---|---:|
| Node | 43 / 17 / 12 | 350,266 |
| Python | 42 / 17 / 12 | 346,650 |
| ELF | 42 / 17 / 12 | 346,640 |
| Windows ZIP | 42 / 17 / 12 | 346,644 |

- `p5h/dc_runs/ac33_bidirectional_610b70f1/summary.json` 为同一文件下的双向操作。Linux Chrome 直连和 Windows Chrome 真实 SSH 分别验证三宿主。单服务两页初始文档相同，交替换侧、替换、追加、聚焦、视口和附件操作。各 226 条命令，六组共 1,356 条，108 次核对未操作页均相同。未发现原文请求或页面异常。
- Windows 客户端 `remote_liberty_ir_` 前缀的下列目录的 `report.json` 覆盖同版本的 SSH 附加场景。按 Node、Python、ELF 顺序，网表为 `a0hzc3`、`iXhztG`、`BWBNAw`，附件为 `zjZGlM`、`goXMPl`、`DpnRl1`，AIG 为 `uogpiA`、`EAarJ3`、`KEA9Lz`。另有 `workbench.json` 覆盖三宿主配对、Tcl、别名、重复命令、冲突和断开。三组都验证了独立页面，包含 Compare、启动参数 `--focus gate`、重取、文件改写和恢复拒绝。
- `p5h/dc_runs/extra_full/` 的 `full_npm.json`、`full_elf.json`、`full_python.json` 各覆盖 5 组 185 条正常和 185 条边界命令，无缺项。三宿主分别通过两种权限的服务器浏览，Node 与 Python 各通过 11 条选择器检查。`日志/p5hextra.log` 记录日志、Debug、启动、VS Code 任务、文件工作台、Mapping Compare 与 AIG，`日志/p5hinput.log` 另有 11 项浏览器回归。
- Linux 使用固定版本 QuickJS-ng 0.12.0 和 zlib 1.3.2。`日志/p5hhelpers.log` 对两种目标各验证 99 个模块、8 个 Git 归档场景和 4 组源码包测试，涵盖系统命令不可用、强制运行时和缺失或不兼容的解析器。Windows 和 Linux 的独立辅助程序分别为 1,954,816 B 和 1,855,400 B。
- `日志/p5hcompat.log` 中 Tcl 桌面模拟超过 15 秒，`日志/p5hcompat-retry.log` 的 Tcl 通过，CMake 增量构建超过 240 秒。保留两轮失败。原时限和同一个 ELF 重新运行，`日志/p5hcompat-final.log` 全部 10 项通过，另通过空 PATH 单文件和 Tcl 就绪、控制、Unicode 路径和错误传播测试。两份 Linux 程序最高 GLIBC 2.17，主程序无动态 C++ 或 GCC 运行时依赖。

## 发布门禁与交付包

运行时间为北京时间 2026-12-22 至 23 日。最终门禁和交付对象均为同一代码提交。其后独立提交的复验记录不进入已验收二进制。没有向外部发布、推送或覆盖原发行包。

| 检查 | 结果 |
|---|---|
| Linux 正式报告 | `p5h/dc_runs/release_acceptance/release-sJnpMe/report.json`，schema 4，`npm run test:release` 返回 0，24 组全部通过。Linux 和 Windows 上分别用 `verify` 核对提交。两端 SHA-256 一致，为 `51940be5d8312cb55f824df7d254e3f46dba9a7cdd6ee73710924b527e00aafa` |
| 单测与架构 | 5,182 项中 5,181 通过，1 项平台专用测试跳过，失败和取消均为 0。725 个模块、2,196 条依赖，无法解析、越层、环均为 0。候选文档检查 3,620 个链接，缺失 0，跳过 8 个本机绝对制品路径 |
| 动态工作流 | 完整 18 组含 Yosys、事件、Tcl、工作台协议 69 项和 Live Provider 10 项，另有新增服务器文件 IR 组 12 项。诊断未放宽。实际输入清单、版本和统计保留在正式报告 |
| 映射验证 | 默认 `native-layered`，47/47 严格案例，47 个设计、141 份输入、282/282 全图配置。proc、coarse、mapped 各 94，Bus 和 Bits 各 141，45 秒原时限、无回退、硬违规 0 |
| 基准 | 正式 `benchmark` 三组通过。另在 `p5h/dc_runs/ir/performance_pairs/` 与 `05171af4` 交替三次。1,024、4,096、8,192 节点的 `pipelineMs` 中位数从 458.2、1,874.7、5,375.6 变为 437.0、2,066.5、5,395.4。4,096 组约增加 10.2%，两版三次范围分别 1,731.7 至 2,134.3 和 1,552.3 至 2,368.6。机器有并行任务，范围重叠，未确定因果，不推断布局性能提升 |

Linux 路径相对 `p5h/dist/`。Windows 路径相对本机 `dc_runs/win_610b70f1/dist/`。请按提交和摘要区分同版本产物。

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| `NetlistGraphBuilder-v1.10.6-linux-x86_64-source.tar.gz` | 32,009,144 | `42be0b5eb241513cb3119c8c6654bbacc514fd32ec06772995832a48edc91345` |
| `linux-x86_64/ngb` | 37,389,232 | `dca8d6af7b035a4e17d70559bbdcc3d56bde6eb8ff62c1cf7e2e566fb3613cb4` |
| Linux 源码包内 `runtime/ngb-file-ir` | 1,855,400 | `0dd4417fc6048ed5cdef02cd3c66177dc4d815b3dfe41f69d9b1805a71dd861a` |
| `NetlistGraphBuilder-v1.10.6-win-x64.zip` | 12,434,884 | `ca5f38feb0e2577a8073139ac10e55052d881556d39bbd3d5a6f96be072f980d` |
| Windows 包内 `runtime/ngb-file-ir.exe` | 1,954,816 | `a366f17df0299cf13046c02df564eaf9e078b1c68018e8dcdc206c3d715c5a9c` |

Windows 用已验证的 `report-610b70f1.json` 构建。按[发布规范](../release_acceptance.md)使用 `-SkipTests` 跳过本地重复单测，保留报告验证、Windows 构建和启动冒烟。正式 ZIP 实际解压到独立目录，CPython 3.14.0、空外部工具路径、两页、Tcl、两个 BLIF 图、网表、8,685 B SVG，外部请求 0。核对 ELK、QuickJS-ng、zlib 许可。移走和替换解析器的失败、已打开文档不变、本地选择和恢复后重新导入均经验证。另对 65 MiB 库的专属测试实例强制结束父进程，241 ms 检查时子进程已退出，见 `exit_XAZeuN/summary.json`。

Windows 完整工作台报告 `windows-full-610b70f1.json` 的 SHA-256 为 `4e59818d2f7859850008903a3c12e475b53b130b3b78202fc5f06b8e3a721f01`。host、design、navigation、analysis 和 limits 五组执行完成，退出 0。按 `src/contracts/workbench_commands.json` 对照两个命令集合，正常 185/185，参数边界 185/185，无缺项。

`p5h/dc_runs/official_src/` 另一次解压验证了私有解析器、9 个启动测试和 Node、Python、ELF 各 4 组双页复测。`日志/p5hofficial.log` 有 12 份正式包复测的分通道汇总，原文、上传、泄漏、不可读均为 0。Windows 独立双页记录在 `evidence-610b70f1/<场景>/windows/acceptance.json`。

`dc_runs/win_610b70f1/dc_runs/ac33_windows_610b70f1/summary.json` 记录 Windows 同一文件的双向操作 226 条命令、18 次对侧检查，另有 44 条补验命令和 4 次对侧检查。gzip 和 65 MiB 库均命中首尾探针。实际暂停结果帧，40 ms `job wait` 报 `WAIT_TIMEOUT / executing`，同一 ID 仍在执行，放行后提交。重新授权恢复 `probe.v` 和末尾选区，Session 不含库模型。唯一一个非零退出来自故意设置的短等待，服务正常退出。

Linux 将归档另行解压后，用 `runtime/ngb-file-ir` 和交付 ELF 实测。`p5h/dc_runs/official_perf/dc_runs/perf/` 是每种入口一次的 1.3 GiB 同机短等待试验。首次等待 1 秒，均收到 `WAIT_TIMEOUT / executing`，原请求最终均提交。Node、Python、ELF 分别用时 5.220、51.508、54.984 秒，数据响应体分别为 1,395、9,037、12,227 B，均为 0 个原文块、1 个模型帧，核实首尾 cell。另走取消分支均保留旧库。`日志/p5hofficialperf.log` 的 ELF 试验出现一条工作台 POST 写入断管告警，未出现页面异常、结果丢失或重复提交。该独立压力试验保留告警，正式报告的诊断要求不变。

归档兼容和回退仅针对本次 IR 契约。更新后需新启动服务并刷新页面，使用本次链接重新配对。普通 Git 检出可用支持的 Node，只有 Python 时选择附带解析器的源码包。旧服务、失效凭据、旧 Session 来源变更时需要重新选择文件。无法恢复配套运行时时保留浏览器本地模式，回退整套经过验证的兼容版本，不恢复原文传输。

### AC-32 补验 · 正式包故障与恢复

重新核对正式报告、Linux 和 Windows 产物、许可与 16 份多页记录，报告验证返回同一提交 `610b70f1`。另在 mfs-remote 将正式 Linux 源码包独立解压两次，用 Python 宿主和 Chrome 146.0.7680.164 实测。包校验结果在 `p5h/dc_runs/ac32_review_wfSX860g/package.json`，恢复记录在同目录的 `retry/result.json`，后者 SHA-256 为 `33a333151accb525382585d26637bc5ec2bd032aaca0e0c8edf97417b35c87e7`。

| 条件 | 观察结果 |
|---|---|
| 启动时缺少解析器或使用错误协议 | 两次均报 `FILE_IR_UNAVAILABLE`，退出码 2，均未发出 `ready` |
| 第一份包运行中移走解析器 | 服务器导入报 `ENOENT`，原文档 `probe` 保留。在浏览器选择本地文件可打开 `local_demo` |
| 恢复兼容解析器 | 重新导入和同服务 Session 重新授权后均恢复 `probe` |
| 第二份完整包重启服务并重新配对 | 保留失效档案，提示重新选择。重选后导入和再次授权恢复均成功 |

同一请求号重发只有一次授权和确认。两次服务退出码均为 0。原文块请求、标记泄漏、上传、外部请求、页面错误和不可读响应均为 0。首次试跑因 Chrome 临时路径过长未启动，随后一次在离页时覆盖了测试档案。缩短临时路径并改为导航前注入旧档后重跑，表中仅统计完整复验结果。

## 验收证据索引

**签收记录**　2026-12-23 的 `5ed4a806` 记录了当时的 31 项实测和 AC-22、AC-32 两项用户签收。随后对同一候选 `610b70f1` 完成上述两项独立复验，现为 33/33 项实测通过。补验记录单列，正式报告仍为原有 24 组。

以下按[验收标准](../plans/server_file_ir_acceptance_2026_12.md)列出对应证据。多宿主路径中的 `正式报告/` 指 `p5h/dc_runs/release_acceptance/release-sJnpMe/`，`IR/` 指该目录中 `server_file_ir/`。报告中的通过数仅对应实际执行的断言。上一阶段的实测条件保留在各阶段复查记录中。

| 编号 | 核验内容和证据 | 结论 |
|---|---|---|
| AC-01 | `remote_liberty_ir.test.js` 逐项比对命令清单、输入位置和别名。`正式报告/remote_protocol.log` 与全量命令报告覆盖 shell、内联及调用方 | 通过 |
| AC-02 | `server_input_baseline.test.js`、Worker 及帧单测和 `p5e/dc_runs/ir/capacity/models.json` 对照本地计算的 10 份参考模型，包括引用、Map 和特殊键 | 通过 |
| AC-03 | `日志/p5hextra.log`、`日志/p5hhelpers.log`、`日志/p5hcompat-final.log`、Windows 独立解析器测试核对实际内核、跨块 UTF-8、gzip、退出及回收。许可和版本见交付记录 | 通过 |
| AC-04 | `p5e/dc_runs/ir/capacity/` 的 16 份 JSON 和 [P0](server_file_ir_p0_review_2026_12.md) 的资源限制。实测阈值见专项验证 | 通过 |
| AC-05 | 已退役的 `input-chunk`、未知版本、缺少协商、403/404 旧启动器与裸链接。`startup-controller.test.js` 和 `IR/` 中附件测试核实新旧清单均不提供文件 | 通过 |
| AC-06 | `file_ir_observer.test.js` 注入标记，`IR/` 检查请求与响应，覆盖控制消息、转义、Base64、跨帧与重试。另有 Node + Chrome 的调用计数和重试验证，范围见专项验证 | 通过 |
| AC-07 | 单测和三宿主协议覆盖越权、受保护路径、错误连接、文件改写和超额拒绝。`p5h/dc_runs/extra_full/` 验证目录权限及选择器 | 通过 |
| AC-08 | `file_ir_frames.test.js`、`remote_liberty_ir.test.js` 及 `capacity/wire.json` 验证大小、顺序、引用、重取和拒绝发布，SSH 密集网表 283 帧 | 通过 |
| AC-09 | `extended.log`、`IR/` 和性能报告验证短等待、同 ID 继续、排队与执行中取消、旧库保留及迟到帧。Node 插桩副本的六时点双分支 12/12 通过 | 通过 |
| AC-10 | 同 ID、冲突、授权和确认重试、断线、过期分别见远端协议及 `remote_liberty_ir.test.js`、`workbench_liberty_ir.py`、`WorkbenchJobsTest.cpp`。结果先释放，已完成回执保留 600 秒 | 通过 |
| AC-11 | 实测三种大库入口、单成员 gzip、Single/Compare、首尾 cell、卸载与推断。`日志/p5hinput.log`、大库和 SSH 报告。Single 和 Compare 切换的网表解析次数及持久化检查见专项验证 | 通过 |
| AC-12 | Node 真实页面导入损坏库与拼接 gzip，实际故障回执及 JSONL 保留旧库。独立离线内核、Python 子进程和 Windows 故障演练补充。实际页面 5/5，含故障日志和资源回收，详见补验 | 通过 |
| AC-13 | 实测同机和真实 SSH，见前表。两种宿主均达到列明的 35 ms 优化目标。本次重新执行新旧交替三轮。另用观察副本拆分时序和控制流量 | 通过 |
| AC-14 | `multi-source-import.test.js`、追加与身份单测，`IR/netlist` 及 SSH 网表用例实际走同名、服务器与本地混合追加。引用及旧输入不变 | 通过 |
| AC-15 | 同一服务两页切换 Compare、替换单侧与导航未串页。`IR/netlist` 和双向补测已执行。嵌套实例、合并、索引和取消详见 14 项补验 | 通过 |
| AC-16 | 内容指纹与来源顺序、v1/v2 迁移、v3 拒绝缺项、同名改写，见 [P2](server_file_ir_p2_2026_12.md)、单测与 `IR/netlist` | 通过 |
| AC-17 | `session_source_reuse.test.js`、`session_compare_pair.test.js` 及 `p5h/dc_runs/extra_input/session_*` 验证重载、局部状态和失效拒绝。Node 的配额、断线与关闭时序补验见上 | 通过 |
| AC-18 | `remote_attachment_ir.test.js`、`parse_worker.test.js` 及 `IR/attachment` 对照单位、作用域、对象引用、混合回执和两页 Timing 隔离 | 通过 |
| AC-19 | 更新后的 Golden 来源拒绝、旧字段和负坐标、真实往返及 Debug 权限检查。见 `日志/p5hextra.log` 与 `p5h/dc_runs/extra_input/golden_roundtrip_e2e.log` | 通过 |
| AC-20 | 算子配置、拒绝篡改、冲突及写入失败单测，`IR/attachment`、通用 JSON 及全量命令验证 | 通过 |
| AC-21 | 三种启动参数、错误码、授权、普通清单与重复获取。见 `startup_file_ir.py`、`日志/p5hhelpers.log` 和四宿主附件报告 | 通过 |
| AC-22 | `startup-lifecycle-e2e.mjs`、`vscode_task_startup.py`、Tcl、无桌面与授权启动双页。VS Code Remote-SSH 下的延迟、刷新、聚焦、取代、首次轮询及三入口见 AC-22 补验 | 通过 |
| AC-23 | DOT、BLIF、映射与 AIGER 拒绝。见自动单测、`日志/p5hextra.log` 及 `IR/aig` | 通过 |
| AC-24 | CI 输入传播和原始字符串、歧义及非法组合。见 [P4](server_file_ir_p4_2026_12.md) 与四宿主 AIG 测试 | 通过 |
| AC-25 | 图与附件身份、重载、存储上限、下载限制。`aig-storage-e2e.mjs` 与 `aig_collection_manager_e2e.mjs` 通过，SSH 覆盖改写拒绝 | 通过 |
| AC-26 | `aig-import-batch-e2e.mjs`、单测及 `IR/aig` 验证歧义、跳过与原子提交，拒绝第二张图无效的批次 | 通过 |
| AC-27 | 见 `local_import_batch_e2e.mjs`、`IR/attachment` 与 `IR/aig`。混合批次、部分失败、补交与旧目标已测。三宿主另各通过 13 项补验 | 通过 |
| AC-28 | 11 组补充浏览器、Mapping Compare、Live Provider、仪表副本、离线包解析器失效时本地仍可选文件。在服务器能力不可用时，三宿主各通过 15 项本地操作检查 | 通过 |
| AC-29 | `日志/p5hextra.log`、`日志/p5hinput.log`、真实 SSH 及 `正式报告/server_file_ir.diagnostics.jsonl`。Liberty 错误带操作、请求、文件、原始异常、行列与旧库处置，实际核对 Log 详情与 JSONL 一致。取消和另一页无对应错误。见专项验证 | 通过 |
| AC-30 | 实际启动器、Linux 三协议宿主、四种完整工作台、Windows 离线环境、Tcl、真实 SSH 与 VS Code 任务测试见平台记录。IDE 端口转发见 AC-22 补验 | 通过 |
| AC-31 | 干净提交 24 组验收、独立验证、完整 47 与 282 配置、基准和文档见正式报告。正式报告未覆盖的手工检查仍列在对应编号 | 通过 |
| AC-32 | 同提交正式包、摘要、许可及离线加载见交付记录。故障注入、同服务重授权和整包重启见 AC-32 补验。升级与回退条件见候选版发布说明 | 通过 |
| AC-33 | 同机、Windows 包与真实 SSH 同服务双页，具体范围见独立记录。操作期间未检出串页、误取消或误报错 | 通过 |
