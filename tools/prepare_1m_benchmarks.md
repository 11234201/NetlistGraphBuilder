# 百万门级 Shell 测试准备

## 先验证离线链路

在 Linux 使用 Node、Tcl 8.5+、Python 3、Chrome 和已有 Playwright。设置 `NGB_CHROME`、`NGB_PLAYWRIGHT_MODULE` 分别指向浏览器可执行文件和 Playwright ES 模块，使用真实 Yosys 时另设 `NGB_YOSYS_BINARY`。这些工具只用于验证。浏览器运行时仍直接读取仓库的离线 ES 模块。

```sh
npm run test:large-shell
npm run test:large-shell-yosys
```

第一项依次执行客户端、冷启动、密集导航、并发 pass 和交互时延测试。某组未达标会继续采集其他组的报告，最终退出码非零。第二项单独验证真实 Yosys 示例。代理按需生成 1,024,000 个叶单元及热点模块，不会生成真实芯片的验收记录。默认布局采用产品默认值，可用 `NGB_INTERACTION_PROVIDER` 指定其他在用提供者。执行前确认本机没有多余的并发性能测试。

在待比较的旧工作树中仅加入基线探针及其助手，执行 `NGB_LARGE_COMMIT="$(git rev-parse HEAD)" npm run benchmark:large-shell-baseline`。原始基线存入 `dc_runs/large_shell_baseline/`。浏览器报告位于 `dc_runs/large_shell/<场景>-<设计>-<随机后缀>/report.json`。端到端时间包含 Tcl 通信与双动画帧通知。需要同时检查提交耗时、绘制耗时、手势帧间隔、主线程阻塞、选区回传和报告中的机器负载。

验证独立打包的程序时，`NGB_LARGE_LAUNCHER` 可设置为完整可执行路径。代理测试会直接传递回环 Provider 地址，凭据只取自环境。Windows 另需指定 `NGB_TCLSH` 与 `NGB_PYTHON`，Playwright 模块用 file URL。真实 Yosys 流程仍在 Linux 运行。

## 两份真实输入

将资产放在服务器的忽略目录或只读池。保留上游版本、平台库、综合器版本、日志和校验值，遵循上游使用条件。不要将网表、数据库或日志加入 Git。

1. 参考 [ORFS 的 bp_quad 配置](https://raw.githubusercontent.com/The-OpenROAD-Project/OpenROAD-flow-scripts/master/flow/designs/nangate45/bp_quad/config.mk)。从配套环境的 flow 目录执行下列命令，检查顶层 bsg_chip 仍保留子模块。保留 results/nangate45/bp_quad/base/1_synth.v 或层次化 Yosys 输出，记为 bp_quad.v。
2. 从 [ISPD 2013 竞赛页](https://www.ispd.cc/contests/13/ispd2013_contest.html) 获取 [netcard 归档](https://www.ispd.cc/contests/13/benchmark/netcard.tgz)，提取 netcard/netcard.v。使用该版标量门引脚约定，输出引脚名为 o。其他竞赛的映射版本应先验证引脚规则。

```sh
make DESIGN_CONFIG=./designs/nangate45/bp_quad/config.mk SYNTH_HIERARCHICAL=1 synth
```

服务器已有 Open3DBench 的 OpenROAD-3D/flow 镜像，版本 edd8c82c471ecd838137d668d34ee9d3fa45f46b。本次用 Yosys 0.53 配合该目录的同名设计和库显式综合，执行下列脚本。该路径和运行完整 ORFS make 的结果需分开记录。flow 为该目录的本地链接。

```text
read_liberty -lib flow/platforms/nangate45/lib/fakeram45_*.lib
read_verilog -sv flow/designs/src/bp_quad/bsg_chip_block.sv2v.v flow/designs/nangate45/bp_quad/macros.v
hierarchy -check -top bsg_chip
synth -top bsg_chip -noabc
dfflibmap -liberty flow/platforms/nangate45/lib/NangateOpenCellLibrary_typical.lib
abc -liberty flow/platforms/nangate45/lib/NangateOpenCellLibrary_typical.lib
clean
stat -top bsg_chip
write_verilog -noattr -noexpr -nohex bp_quad.v
```

## 首次登记与复查

本次实际索引保留 495 个可达模块定义，展开 1,037,494 个叶单元（含 220 个 SRAM 实例）。bp_quad.v 的 SHA-256 为 `c45b9b165983f4fefb511a643c255d59d4f7fb0b229f65e896d9cbd998f6777b`。综合器报告隐式声明和未驱动线等告警，索引统计 5,937 个 assign、55 个未知方向、1,027 个常量或非标量连接。此数据供浏览器和协作验证使用。netcard.v 共 103,836,777 字节、982,258 个单元，SHA-256 为 `87f25d74731869346aa5a294464a058413d6dda185cf05f3030159c133b2306d`。下载时从官方压缩包前缀提取了完整 Verilog 成员，用两个不同长度前缀确认字节一致。未校验整个归档或其中其他成员。

在两份 .v 所在目录首次登记，确认来源和 SHA-256 后保留原始 manifest，复测时不要重生成。若文件发生变化先查明原因。两份输入都必须存在且互异。清单不超过 64 KiB，使用 UTF-8，路径相对于清单。

```sh
python3 - <<'PY'
from pathlib import Path
from hashlib import sha256
import json
cases = []
for name, top, floor in [('bp_quad', 'bsg_chip', 1000000), ('netcard', 'netcard', 950000)]:
    path, digest = Path(name + '.v'), sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    cases.append(dict(name=name, topModule=top, hierarchical=name == 'bp_quad',
                      expectedMinCells=floor, kind='verilog', path=str(path), sha256=digest.hexdigest()))
with open('manifest.json', 'x', encoding='utf-8') as out:
    json.dump(dict(version=1, cases=cases), out, indent=2)
PY
```

回到仓库根目录，按实际位置设置路径。默认使用 dc_runs/benchmarks_1m/manifest.json。清单验证检查文件和哈希，索引器独立复核哈希、层次、根和展开后的叶单元下限。数据库应和清单同目录。已有同名数据库时拒绝覆盖。

```sh
export NGB_LARGE_CORPUS_MANIFEST=/path/to/benchmarks_1m/manifest.json
dir=$(dirname "$NGB_LARGE_CORPUS_MANIFEST")
export NGB_LARGE_LIBERTY="$dir/flow/platforms/nangate45/lib/NangateOpenCellLibrary_typical.lib"
export NGB_LARGE_STA="$(command -v sta)"
export NGB_LARGE_SDC="$dir/flow/designs/nangate45/bp_quad/bsg_chip.sdc"
npm run test:large-corpus
python3 -B tools/index_large_corpus.py "$NGB_LARGE_CORPUS_MANIFEST" netcard "$dir/netcard.sqlite"
python3 -B tools/index_large_corpus.py "$NGB_LARGE_CORPUS_MANIFEST" bp_quad "$dir/bp_quad.sqlite" \
  --lib "$NGB_LARGE_LIBERTY"
export NGB_LARGE_LAUNCHER="$PWD/build/native/ngb"
npm run test:large-shell-real
```

真实浏览器场景使用 Node 24 内置 node:sqlite，只读打开已经登记的索引。缺项、哈希不匹配、规模不足或缺数据库均使验收失败。每个设计通过实际 Tcl、Broker、浏览器、Provider 执行延迟聚焦、局部路径和全局搜索，断言路径两端可见、无整模块叶图请求。选择目标来自真实局部连接。索引只投影命名引脚的标量门连接，忽略 assign、常量与复合信号，输出缺失计数。模块边界引脚可能没有方向。应保留这些诊断，不可将局部路径结果用作完整 STA 或跨模块连通性证明。写锁、版本发布与跨层路径另由代理及适用的 Yosys 场景验证。

## 层次浏览与时序专项

在 Linux 上准备 Node 24、Python 3、Tcl、Yosys、Chrome、Playwright 及上面的两份已登记网表和索引。构建 Native 启动器可执行 `cmake -S . -B build -DCMAKE_BUILD_TYPE=Release` 和 `cmake --build build --parallel 4`。确认 `NGB_LARGE_LAUNCHER` 指向本次构建，`NGB_LARGE_LIBERTY` 指向生成 bp_quad 索引时的同一份 Nangate45 库。已有索引时直接复测，跳过首次登记与建库命令。

```sh
export NGB_LARGE_COMMIT="$(git rev-parse --short HEAD)"
npm run test:large-shell-hierarchy
```

完整的 `test:large-shell-real` 已包含本命令。[执行器](test_large_hierarchy.mjs)交替运行三条流程，各启动三个独立会话。只要有一个错误，最终退出码就非零。终端列出的 `dc_runs/large_shell/hierarchy-suite-*/acceptance.json` 保存九项结果、诊断计数、测量摘要和各次 `report.json` 路径。保留本次完整目录，包含测试重建的数据库、原始样本、日志和失败详情。不要并行运行其他性能套件。[实测记录](../docs/progress/large_shell_1m_2026_12.md#三轮验收)分别列出默认调度与固定 CPU 的结果。

- **真实层次。** 校验清单与拓扑，分开统计标准单元、宏和未知类型。先由已核验的只读索引提供局部数据。打开页面时测试进程异步启动独立 Python 解析器，直接读取原始 bp_quad.v。手势、Tcl 本地命令和再次聚焦必须在解析期间完成。校验新索引后用它读取第二对实例。首次从零构建索引所需时间单列。测试进程负责启动和切换索引，未改变产品的打开流程。
- **实例对比。** Tcl 驱动真实 Yosys 读入可重复生成的 NAND2_X1 层次，按最后一个版本的实际实例计数，展开应有 1,048,580 个门。Playwright 操作 A、B 下拉框和图上的实例引脚，从 `bank_east`、`bank_west` 分别进入 `u_lane`，对调父模块后复查。每轮检查 46 个采样点。该设计利用层次复用，负载与 495 个定义的真实网表分列。
- **原始网表与真实 STA。** [端到端用例](../tests/e2e/large_opensta_e2e.mjs)使用产品 Tcl 入口，直接从原始 Verilog 启动，OpenSTA 同时加载完整设计、所有 Liberty 和原始 SDC。初始目录、层次图、完整索引、命名模块、时序就绪前的实例和连续手势分别验证。就绪后自动显示时序，执行刷新、Shell 局部聚焦、手选同定义实例、交换 A/B，再展开父层比较第二对。每轮在 GUI 和 Tcl 核对 8 次读数。原始网表的哈希、完整索引和分析运行须一致。

每轮原始输入的 `report.json` 中，`progress` 记录结构索引和后台 STA 是否复用了画布加载框。检查阶段、未知总量、鼠标穿透、经过时间和结束收起。另用 `npm run test:live-provider` 在可控慢响应下确认等待设计、展开层次和手动刷新时加载框在回包前出现，核对取消后的旧图、重试和日志。桌面会话提前启动及失败清理由 `python3 -B tests/e2e/ngb_tcl_shell_e2e.py "$NGB_LARGE_LAUNCHER"` 检查。

前两组使用可控报告核对作用域。索引组检查实例中导入后重开定义仍有 −0.625 ns，父报告在裸定义上无值，下钻两个实例分别读到 −0.5 和 0.75 ns。Yosys 组通过 `gui_load_timing` 导入父模块报告。这些固定值只用于作用域回归。

### 单跑原始输入

使用 [Shell 操作指南](../docs/guide/11-shell-bidirectional-workflow.md#从层次网表查看实例的真实时序)的环境变量。`NGB_LARGE_NETLIST` 指向上文登记的 `bp_quad.v` 时，单跑真实 STA 无需清单、netcard 或预建 SQLite。SDC 是可执行脚本，只使用可信输入。实测 OpenSTA 2.6.2，标准库旁需有匹配的 `fakeram45_*.lib`。本用例用 23 份库、8 个时钟。工具缺失、约束无效、单元无法链接或数值不符均失败。

```sh
export NGB_LARGE_NETLIST="$dir/bp_quad.v"
npm run test:large-shell-opensta
"$NGB_LARGE_STA" -no_init -no_splash -threads 1 -exit tests/e2e/opensta_reference.tcl
```

最后一条命令独立生成参考报告。按同一时钟和跳变核对四个物理引脚的到达时间、要求时间和裕量，误差上限 0.00001 ns。参考值只在[验收代码](large_opensta_acceptance.mjs)中使用。全设计最差 setup slack 约 −143.368 ns，负值为此设计在给定约束下的分析结果。

### 按操作验收

下表为[代码中的硬上限](large_hierarchy_acceptance.mjs)。按未取整值严格小于上限判断。离散操作逐次验收，包括首次访问。首图从创建 Tcl 进程计时，包含启动器、浏览器、配对以及 Yosys 组的综合步骤。外部测试资产校验和预建索引准备独立于首图。GUI 切换核对目标内容并等待两次动画帧，Shell 返回、作业完成和可见结果分别核对。

| 操作 | 上限 |
| --- | --- |
| 从 Tcl 启动到目标首图、打开页面、启动 Yosys 和 NGB | 各 5 s |
| 配对请求到目标可见、启动 Tcl、打开模块、进入实例 | 各 1 s |
| 后台重建索引、每个 Yosys pass、校验实时门数 | 分别 60 s、2 s、5 s |
| 原始输入首个层次图、后台全设计 STA、就绪后自动显示标注 | 分别 5 s、60 s、1 s |
| Shell 异步提交、重复聚焦到画面、本地时钟命令 | 分别 30、400、100 ms |
| 层次目录打开或展开、选择 A/B、适配画面、选择门、查看 Timing、刷新时序 | 各 500 ms |
| 进入 Compare、应用父模块对 | 分别 2 s、1 s |
| 导入报告、查询作用域与时序、忙态提示、恢复 | 各 1 s |
| 解析期间连续 3 s 平移缩放 | 帧间隔 P95 20 ms，最长 200 ms，总阻塞 50 ms |
| 含视图提交的离散操作序列 | 帧间隔 P95 50 ms，最长 200 ms，阻塞时间占比 5% |
| 浏览器 JS 堆采样峰值 | 300 MiB |

阻塞时间累计每个长任务超过 50 ms 的部分。离散操作期间排除等待后台计算的空闲段。禁止用全程平均值掩盖单次超限。诊断同时检查浏览器、Process Log、JSONL、启动器和退出清理。两个 bp_quad 场景各核对八次缺失驱动告警。索引组还允许一次注入忙态和一次 Search-first 未匹配。原始输入组只允许三次局部锥部分匹配，每次 37 个引脚中图内 16 个、图外 21 个，完整模块和对比图不能有未匹配。Yosys 只允许换回父图时两侧各一次深层引脚未匹配，重新进入后必须完整匹配。
