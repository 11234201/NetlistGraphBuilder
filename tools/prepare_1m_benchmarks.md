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
npm run test:large-corpus
python3 -B tools/index_large_corpus.py "$NGB_LARGE_CORPUS_MANIFEST" netcard "$dir/netcard.sqlite"
python3 -B tools/index_large_corpus.py "$NGB_LARGE_CORPUS_MANIFEST" bp_quad "$dir/bp_quad.sqlite" \
  --lib "$dir/flow/platforms/nangate45/lib/NangateOpenCellLibrary_typical.lib"
npm run test:large-shell-real
```

真实浏览器场景使用 Node 24 内置 node:sqlite，只读打开已经登记的索引。缺项、哈希不匹配、规模不足或缺数据库均使验收失败。每个设计通过实际 Tcl、Broker、浏览器、Provider 执行延迟聚焦、局部路径和全局搜索，断言路径两端可见、无整模块叶图请求。选择目标来自真实局部连接。索引只投影命名引脚的标量门连接，忽略 assign、常量与复合信号，输出缺失计数。模块边界引脚可能没有方向。应保留这些诊断，不可将局部路径结果用作完整 STA 或跨模块连通性证明。写锁、版本发布与跨层路径另由代理及适用的 Yosys 场景验证。
