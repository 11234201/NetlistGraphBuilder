# C++ Provider 性能与 Overview 两项例外收口记录

日期：2026-12-12。执行步骤见[计划](../plans/yosys_cpp_performance_followup_2026_12.md)；[首轮历史例外](yosys_cpp_plugin_execution_2026_12.md)原样保留。远端根目录为 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_perf_followup_20261212`，以下产物路径均相对此目录。

节点提交：YPF-00 `1f184666` 固定基线与原门禁；YPF-02 `cf1962b7` 实现投影编码；YPF-03 `6b9b2988` 记录连续五轮严格验收；YPF-04提取器修复 `b00fcaa2`。各节点的两轮检视、修复和复测见下文及[工作日志](work-log.md)。

## C++ 性能目标：连续五轮通过

基线 `5523b2ed`，投影编码实现 `cf1962b7`。原 `benchmark.mjs` 未修改，1024单元、16真实保留版、3预热/20次交错样本、完整 DTO 对照、HTTP 至客户端 JSON parse、nearest-rank p50/p95、FIFO 和干净退出均不变。五轮为连续批次，未重试、未筛样、未绑定CPU/改变优先级；每轮要求 `cppP50 < pythonP50 * 0.5`。

| 轮次 | C++查询 p50/p95 ms | Python查询 p50/p95 ms | p50改善 | C++/Python发布 p50 ms |
| --- | --- | --- | --- | --- |
| 1 | 99.85 / 122.68 | 247.48 / 303.85 | 59.65% | 126.05 / 479.76 |
| 2 | 93.56 / 114.42 | 242.48 / 282.38 | 61.41% | 125.79 / 488.77 |
| 3 | 101.13 / 123.94 | 240.84 / 290.41 | 58.01% | 126.24 / 479.71 |
| 4 | 92.40 / 111.42 | 225.49 / 291.69 | 59.02% | 126.30 / 484.94 |
| 5 | 83.13 / 115.33 | 247.71 / 330.70 | 66.44% | 123.13 / 483.97 |

五轮均严格超过50%，两名独立 reviewer 从每轮20个原始样本重算并核验 SHA/退出/保留数。该结论针对原验收样本与已记录环境。

- 汇总：`dc_runs/phase4_yosys_cpp_plugin/repetitions-zHQCTd/acceptance.json`；原始轮目录 `benchmark-2SpuE9`、`benchmark-JvQDyx`、`benchmark-lvaSv4`、`benchmark-wF7k7t`、`benchmark-fQAGWk`，均在同一父目录。
- 原脚本 SHA256：`2eac4bf33d386147b99e71ab2b8dea4dd332d7ced213c22f30887c0c78df600f`。
- 候选插件 SHA256：`fdf963fbcf2ed290e2f0621fc3d1af207aaa06b9b71dc0a89a39e21e2eae33ab`；脚本每轮前后还锁定 Python 首档四个源码及插件 realpath、输入/载荷。
- 环境：96逻辑CPU，批次1min load112.17–114.13。C++ warm RSS289996–291324KiB/发布后305692–307820KiB；同隔离目录未优化基线289304/305844KiB，载荷均3215223bytes。没有额外正文缓存，也不宣称内存优势；Python+Yosys仍更省保留内存。

冻结批次的复现命令如下。在 `6b9b2988` 的新干净副本中执行，不要在存有旧证据的目录重建候选插件。该提交包含 `cf1962b7` 实现及五轮验收工具；后续修改 Python 参考实现时必须新建批次，不能覆盖此结果。

```sh
# cwd: 从 6b9b2988 归档得到的全新远端源码副本。
cmake -S examples/yosys_adapter/cpp_plugin -B dc_runs/candidate_build \
  -DCMAKE_BUILD_TYPE=Release -DNGB_BUILD_YOSYS_PLUGIN=ON \
  -DYOSYS_CONFIG=/home/wzh/software/yosys_install/yosys-config \
  -DYOSYS_INCLUDE_DIR=/home/wzh/software/yosys_install
cmake --build dc_runs/candidate_build -j2
ctest --test-dir dc_runs/candidate_build --output-on-failure
NGB_YOSYS_BINARY=/home/wzh/software/yosys_install/yosys \
NGB_YOSYS_PLUGIN="$PWD/dc_runs/candidate_build/ngb_provider.so" \
node examples/yosys_adapter/cpp_plugin/tests/benchmark_repetitions.mjs
```

## 原因与实现

真实1024cell/3150711bytes DTO 的20样本诊断表明：ScopedModule copy约23.53ms，Handle约24.57ms（已包含copy，不能相加），Dump32.06ms，释放12.42ms。Callgrind三次缓存查询的指令归因显示Encode44.24%，分配/释放约16%及map操作；不把仪器耗时当延迟验收。

HTTP改用共享请求生命周期的 `HandleEncoded`：完整模块查询 pin 不可变快照，对 occurrence/root 字段作窄投影，直接由原Encoder编码完整 envelope；不复制再析构整份树、不加文本缓存或全局COW。保留完整值数/深度/UTF-16/字节预算、转义、作用域验证和原异常 once 日志。版本句柄与取消登记一直保留到编码完成，cleanup后再确认取消。

候选分段 HandleEncoded34.92ms（仍含完整编码），socket完整收包88.02→35.89ms。这些阶段数字不含客户端JSON parse，只解释优化机制；上表才是最终性能验收。

## 代码检视与回归

- 两轮独立检视覆盖快照生命周期、只读投影、同预算、取消竞态、错误ID/原异常及日志去重；无未解决阻碍。
- 新增 EncodedQueryTests：新旧接口逐字节/解析等价、scope/occurrence/includeLeafCells=false、四预算、淘汰句柄和在途取消；HttpTests核对编码错误owner/原异常/exactly一次记录。
- Release4/4（3.76s）、ASan/UBSan4/4（26.28s）、TSan4/4（79.06s），编译零警告。日志 `dc_runs/ypf02-{build,ctest,asan-ctest,tsan-ctest}.log`。
- 实际综合/协议/50路持续混合查询与20次发布通过；完整浏览器 `run-dCzc0g` 验证懒加载、Overview、参数化Pin双向、SVG/Canvas历史Compare、真busy/stale保图、Log详情与JSONL38rows/secret0。原始产物 `dc_runs/phase4_yosys_cpp_plugin/run-dCzc0g/`。

## Overview：提交前定位与审查

用户明确指定另一活跃chat先提交，本chat不覆盖或暂存其源码。原样新隔离基线52.43ms，原50ms阈值失败；CPU profile显示三次访问前仍建立完整 signal query/immutable/interval 索引。

外部候选只读 hash `590bd9b06cd23440d2c1cccf6c6b7f9864b698a14eca79fa3bf84e9800794f21`，物理槽证据可以直接证明完整源范围时避免全量索引，否则回退原查询。只读独立审查未见错误归并/未知方向绕过；2013nodes/2057edges的8次cold三visit为18.44/7.46/4.98/4.07/26.06/4.17/3.34/3.13ms，隔离重定向imports的focused11/11。产物 `dc_runs/overview_profile/`。

以上是提交前阶段证据，不能替代干净提交版本的原测试和完整套件。提交后的正式验收见末节。

## 最终参考实现兼容性复核

外部候选同时修改 Python DTO 和 pass 调度。只读复制三份 Python 源码并记录前后 SHA，在独立 `dc_runs/alias_candidate_diagnostic/diagnostic.json` 对照7个真实 RTL 反例：混合自指alias、交替片段、非零升序、常量片段4例的 assigns 不一致；全identity、全alias、转义scalar3例一致，所有非assign字段严格一致，宿主均干净退出。最小差异为 C++ 输出 `w[1:0]={w[1],a[0]}`，新 Python 仅输出 `w[0]=a[0]`。

YPF-04修正提取器，仅输出连续非identity片段；新旧声明、canonical排序、非零升序、常量与转义scalar保持准确。放大预算按原JSON编码精确计算assigns子树的值数/UTF-16文本/字节，在构造每个record和引用前预扣；没有更小私有阈值。两轮独立检视修复了最初的放大风险、保守字节估计及脚本跨块凭证检查。

- 专用 `dc_runs/alias_build` 从 `dc_runs/alias_candidate_source` 构建，保留根目录旧源码与冻结插件不变。提取器SHA `55c5c74260276903b20520aec156641bec4d57c14651398ec33507680877162c` 与提交 `b00fcaa2` 完全相同，插件SHA `871de42fc4364624236a9178922215a1c973cf54552b7dcceefe372ddf98f864`；零警告、CTest4/4（3.52s）。新7例完整同pass DTO/codec/位序对照均通过 `alias-runs-Ozyay1`（临时oracle SHA `ae2609f1…`），日志 `dc_runs/alias-runs-final.log`。
- 首跑 `alias-runs-FZ8XXW` 失败保留：脚本复用C++宿主导致Yosys全局autoidx累计，Python每例新进程；改为双方每例新宿主，不归一化或删掉canonical字段，最终7例通过。
- `dc_runs/alias-budget.log`：512MiB地址空间内，1024字符名×4096位的2048合法run成功；65530字符名×65536位交替run被构造前拒绝，原ExtractionError仅1条、revision1与旧DTO保留、busy清除，child peak168072KiB。原 `long_signal_smoke.py` 通过，peak36740KiB（`dc_runs/alias-long-signal.log`）。
- Root独立复验CTest4/4（2.21s）及7例完整DTO通过 `alias-runs-Ii5uXe`；临时oracle完整SHA `ae2609f1a76435ccf469a764f61a7e3707a4aa0f8ea30f832c73abae0382bbe8`。节点文档检查1513 links/0 missing（`dc_runs/alias-review-docs.log`）。

以上是外部候选的集成诊断，原批次及插件指纹保留；新提交版本的结果见下文。

## 已提交版本的集成验收（进行中）

用户明确继续等对方提交，不接手其未提交改动。对方最终完成11批提交：Overview `75f26328`、Python alias `dfd1d50c`，集成基线 `32729e20c9348b07173b99e68cca42cad86ffbab`。只从该提交归档到新目录 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_integrated_verify_20261212_32729e20`，本节日志路径相对此新目录；原冻结五轮目录不动。

- 第一遍：原提交的Overview三文件suite18/18通过（`dc_runs/overview-committed-focused.log`），含原50ms断言。源码SHA仍为先前已审的 `590bd9b0…94f21`。
- 第二遍覆盖修正：删除未被graph builder消费的 `maximumMaterializedBits` option循环，保留原8-bit反例一次；增加4098-bit真实compact重复pin反例，显式验证两段、compact标记/sequence、2049-bit去重、冻结源不变。原large fixture/50ms断言不变，三文件19/19通过（`dc_runs/overview-compact-review.log`），测试SHA `5e8de59325fa8816247c0a51bb9c6738881ac70bff4835953530ac9819ecc309`；两轮独立检视未留问题。
- 完整 `npm run test:brief`：3560 total、3559 PASS、0 FAIL、1 SKIP，74.04s（`dc_runs/overview-integrated-unit.log`），原50ms断言在完整套件通过。架构553 modules/1528 edges，unresolved/boundary/cycles均0；文档1545 links/0 missing（`dc_runs/overview-integrated-{architecture,docs}.log`）。
- 新Python参考实现的import闭包新增 `yosys_trace_projection.py`。它不进入本次fullgraph查询/发布计时路径，但属于入口源码，故新批次baseline指纹从4文件扩为5文件；原 `benchmark.mjs` SHA保持 `2eac4bf3…df600f`，不改工作负载、样本、阈值或五轮规则。
- Windows发布复用对方已完成的 `qa-bugfix-20261212` 构建和内置smoke。Root独立比较当前提交的index/styles与整个src目录，共564文件，包内字节差异/缺失均0；ELK许可证SHA与vendor均为 `89591d45…3c1617`。只做轻量本机输入审计，编译/单测/大图仍在远端；未因仅添加可选C++验收脚本而重复构建离线包。
