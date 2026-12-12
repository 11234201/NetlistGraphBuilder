# 标准发布验收

正式发布每个候选提交前，在 Linux 的干净检出中运行 `npm run test:release`。通过后，用同一提交制作各平台发行包。提交或版本变化后重新验收。日常开发、单测、CMake 构建和带后缀的本地验证包均可独立进行。

| 用途 | 命令 | 能否用于正式打包 |
| --- | --- | --- |
| 日常单测 | `npm test` 或 `npm run test:brief` | 否，无需 Yosys 和浏览器 |
| 单独复现完整双向场景 | `npm run test:yosys-release` | 否，允许在有修改的工作区排障 |
| 正式发布验收 | `npm run test:release` | 是，要求报告全部通过且提交和版本一致 |

## Linux 验收机

使用 Git 检出源码，保留 `ngb` 和 `examples/yosys_adapter/start_provider_gui.sh` 的执行权限。准备 Node.js 24、npm、Python 3.10+、Tcl、CMake、支持 C++17 的编译器、gzip、带 ABC 的 Yosys、Playwright 和可启动的 Chrome 或 Chromium。确保 `python3`、`tclsh`、`cmake`、`ctest`、`gzip`、`which` 在 PATH 中。可复用机上已有的测试工具，无需给离线运行时安装依赖。

在仓库根目录按实际安装位置设置路径。若 Yosys 在 PATH 中、Playwright 可直接导入且已安装配套 Chromium，则可省略对应变量。

```bash
export NGB_YOSYS_BINARY=/opt/yosys/bin/yosys
export NGB_PLAYWRIGHT_MODULE=/opt/playwright/node_modules/playwright/index.mjs
export NGB_CHROME=/usr/bin/google-chrome
git status --short
git rev-parse HEAD
npm run test:release
```

验收器在开始和结束时核对工作区。正式入口包含完整单测、架构检查、47 个 mapped 全图严格用例（默认布局引擎、单例 45 秒、硬违规为零）、大图基准及下表的双向测试。既有各平台的启动、离线资源、许可证和 ABI 检查仍需执行。

## 动态覆盖

按[原始场景和 14 项核查表](plans/yosys_ngb_bidirectional_qa_scenario_2026_12.md)分组运行。缺陷编号、适用范围和历史结论见[修复记录](plans/yosys_ngb_bidirectional_bugfix_plan_2026_12.md)中的 B01–B08、Q01–Q10、D01/D02 与 G01–G08。

| 场景 | 验收内容 | 核查表编号 |
| --- | --- | --- |
| Stage 0–2 | 真实 Tcl 和 Yosys 读入、层次特化、参数化实例、黑盒、引脚穿越、转义名、proc、GUI 与 Shell 双向选区和派生对象拒绝 | 1、2、7 |
| Stage 3 | opt 前后 Compare、双侧联动、旧版本选区拒绝、回到 Single、Refresh 与历史 | 3、4、8 |
| Stage 4、D6 | techmap 和 abc 后的大图、Canvas 2D 细节层级、SVG 切换与导出、长名称、Buses/Bits 预算、搜索追加三根聚焦 | 5、9、10 |
| Stage 5 | 写锁恢复、追踪取消、快照淘汰、过期请求保留现场、退出清理 | 6 |
| D1–D3、D7 | 本地与跨层路径、时序叠加、WNS 定位、双侧独立时序和过期状态 | 11、12、13 |
| D4、D5、D8、D9 | 隐藏时钟与撤销、重收敛、Golden 恢复与拒绝、SVG、双页命令与 SSE 隔离 | 14 |

浏览器工作流要求 `regressions`、`timing`、`analysis-compare`、`navigation`、`search` 五组均有逐步通过记录。另运行适配器、原始 QA 助手、大图、历史双页、读入选区、Python 投影与快照测试、原生事件测试，以及 Node、Linux ELF 和 Python 三个宿主的选区与远程协议测试。

时序数据来自[测试夹具](../examples/yosys_adapter/qa_scenario/README.md)，比较优化前 −0.42 ns 与优化后 +0.08 ns。Yosys 负责真实综合，WNS 使用预制报告。`live_provider` 另用可控的 Provider 验证旧时序失效和显式刷新。

## 判定与交接

以命令退出码为零且末行输出 `PASSED` 和本次报告路径为通过条件。每次独立写入 `dc_runs/release_acceptance/release-*/` 或 `yosys-*/`。查看 `report.json` 中的模式、提交、工具版本、各组计数和耗时。失败时先看 `failures.jsonl` 的阶段和原始异常，再查同目录的 `<阶段>.log` 和浏览器子目录中的 `acceptance.json`。

缺依赖、未执行必测项、部分工作流、失败、取消或缺少关键证据都不能放行。仅允许 Linux 单测跳过专属于 macOS 的 Apple lsof 用例。两个动态入口都强制浏览器执行，清除单组过滤、只测标题等开发选项。排障可单独复跑，修正后必须重新完整验收。保留原始失败记录和后续复测结果。

只从可信验收机取回本次 `report.json`，大型日志和截图留在验收机。报告是内部构建记录，未做数字签名。打包机可以先独立运行 `node tools/release_acceptance.mjs verify ./report.json`，成功时仅输出核准的提交号。

### Windows 离线包

在安装了 Git、Node、x64 CPython 和 .NET Framework 编译器的 Windows 构建机上检出同一提交。正式包无后缀，报告路径也可通过 `NGB_RELEASE_REPORT` 指定。

```powershell
npm run release:windows -- -AcceptanceReport .\report.json
```

脚本在清理旧产物前检查报告、版本、HEAD 和发布脚本，随后从已验收提交的 Git 快照构建，包内 `RELEASE-COMMIT` 记录提交号。未提交的并行改动不会进入正式包。`-SkipTests` 只跳过 Windows 本地重复单测，仍要求验收通过并执行启动冒烟。

- 仅验证当前工作区时运行 `npm run release:windows -- -PackageSuffix local`，不读取环境中的报告。
- 演练正式流程时同时传入 `-PackageSuffix rehearsal -AcceptanceReport .\report.json`，在独立名称下验证同一份快照。
- Linux 单文件的源码构建与兼容检查见 [Linux 启动器](LINUX_SINGLE_FILE_LAUNCHER.md)。发布前同样核对验收提交。
