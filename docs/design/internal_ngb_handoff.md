# 内部仓 NGB 联合交接 · C++ 插件与 Tcl Shell

把交接包解压到独立的 Linux 目录，保留目录结构。先确认内部使用授权与依赖许可。内部仓是实现目标，解压目录是参考与练习区。不要把参考树覆盖到内部仓，也不要把设计、代码、配对 URL 或日志发出内网。

## 给内部 AI 的起点

在内部仓启动 AI。把包根的 `AI_TASK.txt` 连同下面两项发给它。只用这一份联合任务即可。没有压缩包时，复制 [T0–T7 计划](../plans/internal_ngb_tcl_ai_implementation.md)开头的任务，参考目录填获准的完整 NGB 仓。

```text
内部仓绝对路径 = …
NGB 参考根目录绝对路径 = …/ngb_handoff
```

| 做什么 | 先读 | 第一次成功应当看到什么 |
| --- | --- | --- |
| 查真实宿主和工具链 | [C++ P0–P8](../plans/internal_ngb_plugin_ai_implementation.md) 与 [Tcl T0–T7](../plans/internal_ngb_tcl_ai_implementation.md) | 由真实源码和命令证明谁读 DB、谁服务 Tcl、谁提交选区、何时释放 |
| 不依赖私有 SDK 学数据接入 | [C++ 教程第 2 节](internal_ngb_plugin_tutorial.md) | 版本 1 的 BUF、非法捕获保持版本 1、版本 2 的 INV、第三次发布后淘汰版本 1 |
| 从 Shell 到界面再回来 | [Tcl 教程](internal_ngb_tcl_tutorial.md) | 文件模式点击转义实例，再让 Tcl 直接管理 C++ 小宿主和工作台 |
| 核对真实插件 | [Yosys C++ 手册](../../examples/yosys_adapter/cpp_plugin/README.md)、[内嵌 Tcl 宿主](../../tests/e2e/yosys_cpp_shell.tcl)、[浏览器驱动](../../tests/e2e/yosys_cpp_tcl_e2e.mjs) | 同一个 Yosys 进程的原生选区随两次真实点击改变，错误作用域与旧版本被拒绝 |
| 换成内部实现 | 按联合计划的依赖表推进 P 与 T 节点 | 独立原生查询、真实工作台与同一请求的回执相符，按节点两轮复核再提交 |

只有 C++ 核心时可先做独立练习。要交付双向能力，P6 的选区接入必须与 T5 联调。实际 STA 另按真实来源签收。若 DB 已变但发布失败，保留旧图供阅读，并禁用对当前 DB 的回选。

## 在隔离副本一次验证参考实现

在包根运行。使用匹配的 Linux 工具链、Bash、CMake、C++17、gzip、GNU coreutils、Python 3、Node、tclsh、带 Tcl 与插件支持的 Yosys 和相同 SDK，以及事先获准安装的 Playwright 与 Chrome。已验证的组合为 GCC 11、CMake 4.2、Python 3.10、Node 24、Tcl 8.6、Yosys 0.53。包内已有前端与所需测试源码，不下载工具链。示意路径需要替换。

```bash
set -euo pipefail
umask 077
sha256sum --quiet -c SHA256SUMS
chmod u+x ngb tools/terminal_log.sh examples/yosys_adapter/start_provider_gui.sh
export NGB_YOSYS_BINARY=/opt/yosys/bin/yosys
export YOSYS_CONFIG=/opt/yosys/bin/yosys-config
export YOSYS_INCLUDE_DIR=/opt/yosys/share/yosys/include
export NGB_PLAYWRIGHT_MODULE=/opt/qa/node_modules/playwright/index.mjs
export NGB_CHROME=/usr/bin/google-chrome
python3 -B tools/verify_ngb_handoff.py
```

`YOSYS_INCLUDE_DIR` 应直接包含 `kernel/yosys.h`。只有完整仓的开发副本可省略包的校验与权限恢复。校验表用来发现损坏，包来源要事先核实。首次构建从新解压的目录开始，切换 SDK 也换新目录。使用短路径和可写的私有临时空间。单文件启动器构建到 `dc_runs/ngb_native/ngb`，真实插件构建到 `dc_runs/yosys_cpp_build/ngb_provider.so`。每次执行在 `dc_runs/handoff-check-*/` 留下 `result.json` 和分步日志，失败返回非零。先看失败步骤，再看对应私有日志。构建与浏览器产物只留在验证机。

在完整 NGB 仓重建交接包时，用干净提交并审查待交付的源码范围。在 Linux 仓根运行下列命令，选择尚不存在的输出文件。生成器只读取该 Git 快照。不会把工作区的临时实验、运行日志或未提交修改拷进包。

```bash
set -eo pipefail
git archive --format=tar HEAD | python3 -B tools/build_ngb_handoff.py dc_runs/ngb_handoff.zip
sha256sum dc_runs/ngb_handoff.zip
```

### 如何判断结果

| 检查 | 证据 |
| --- | --- |
| 构建和契约 | 原生启动器 10 项、C++ 插件构建 6 项 CTest，JS 专项 88 + 124 + 10 + 45。层次专项检查早期连接、真实网表索引、可控时序响应、OpenSTA 启动失败和实例对比。实际 STA 需单独验证。缺 Tcl 导致的少测不能通过 |
| 启动、事件和退出 | 4 项事件测试、9 项 QA 生命周期测试。文件模式实际浏览器执行导航、路径、错误恢复及 Log 详情和 JSONL 对照 |
| C++ 与 Tcl | 真实 `proc` → `gui_focus` → 浏览器 Whole → 点击 `u_left` → SSE → Yosys `select -list`。执行 `opt` 并发布，重放旧事件不得改掉 `u_small`，刷新再点击 `u_repeat`。另跑 C++ 插件浏览器的层次、快照比较、过期和断连诊断 |
| Python 对照路径 | 2 项源身份测试、2 项历史及多页测试、全部 5 条工作流、3 项 QA 样本及 1 项在线大图。实际核对转义信号、总线位段、重连、拒绝后保留、时序报告、导出、Canvas 点击、原生选择和清理 |

这里的 Python 对照使用 [owner 管道](../../examples/yosys_adapter/owner_client.tcl)，C++ 测试使用同进程 Tcl 和固定对象白名单。两条路径都要检查真实宿主结果，不能互相代签。工作台控制、选区和版本推送分开鉴权与验收。真实内部工具应使用对象 API，禁止将回传字符串拼接为命令。

脚本只验证本包的公开参考链路。完整仓另外承担产品门禁，内部仓另做目标设计、真实选区权限、并发、三轮在线大图、内存、查询性能与发布回退。原门槛和失败归属详见两份计划。单次参考运行不能证明这些指标全部达标。本包为选取的开发材料，历史文档中指向其他项目资料的链接、完整 npm 命令、正式发布和完整语料需回到获准的完整仓使用。
