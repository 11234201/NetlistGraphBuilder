# C++ Provider 性能与 Overview 两项例外收口记录

日期：2026-12-12。执行步骤见[计划](../plans/yosys_cpp_performance_followup_2026_12.md)；[首轮历史例外](yosys_cpp_plugin_execution_2026_12.md)原样保留。首批远端目录为 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_perf_followup_20261212`；后续b6/2ae/6fe批次各节注明独立冻结目录，产物路径按所在批次解析。

节点提交：YPF-00 `1f184666` 固定基线与原门禁；YPF-02 `cf1962b7` 实现投影编码；YPF-03 `6b9b2988` 记录连续五轮严格验收；YPF-04提取器修复 `b00fcaa2`。各节点的两轮检视、修复和复测见下文及[工作日志](work-log.md)。

两项例外按原门槛完成收口：Overview原50ms、完整单测和两轮282项三阶段矩阵通过；最终C++ `6fe90843` 的新完整五轮全部严格超过50%，最小改善50.243733%、裕量较小；观测器 `613275d7` 完成32项focused和两轮完整真实浏览器（含提交后复测），两位reviewer及root核验原始证据。旧 `b6eb5ab4` 五轮2/5失败完整保留。产品回归冻结 `2ae59310`（与6fe产品runtime相同），不把并行chat后续frontend变更算入这些证据。以下旧批次数字仅为限定历史证据。

## 首个冻结批次：五轮通过（历史候选）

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

## 已提交版本的集成验收（32729e20/b6历史批次）

用户明确继续等对方提交，不接手其未提交改动。对方最终完成11批提交：Overview `75f26328`、Python alias `dfd1d50c`，集成基线 `32729e20c9348b07173b99e68cca42cad86ffbab`。只从该提交归档到新目录 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_integrated_verify_20261212_32729e20`，本节日志路径相对此新目录；原冻结五轮目录不动。

- 第一遍：原提交的Overview三文件suite18/18通过（`dc_runs/overview-committed-focused.log`），含原50ms断言。源码SHA仍为先前已审的 `590bd9b0…94f21`。
- 第二遍覆盖修正：删除未被graph builder消费的 `maximumMaterializedBits` option循环，保留原8-bit反例一次；增加4098-bit真实compact重复pin反例，显式验证两段、compact标记/sequence、2049-bit去重、冻结源不变。原large fixture/50ms断言不变，三文件19/19通过（`dc_runs/overview-compact-review.log`），测试SHA `5e8de59325fa8816247c0a51bb9c6738881ac70bff4835953530ac9819ecc309`；两轮独立检视未留问题。
- 完整 `npm run test:brief`：3560 total、3559 PASS、0 FAIL、1 SKIP，74.04s（`dc_runs/overview-integrated-unit.log`），原50ms断言在完整套件通过。架构553 modules/1528 edges，unresolved/boundary/cycles均0；文档1545 links/0 missing（`dc_runs/overview-integrated-{architecture,docs}.log`）。
- 新Python参考实现的import闭包新增 `yosys_trace_projection.py`。它不进入本次fullgraph查询/发布计时路径，但属于入口源码，故新批次baseline指纹从4文件扩为5文件；原 `benchmark.mjs` SHA保持 `2eac4bf3…df600f`，不改工作负载、样本、阈值或五轮规则。
- Windows发布复用对方已完成的 `qa-bugfix-20261212` 构建和内置smoke。Root独立比较当前提交的index/styles与整个src目录，共564文件，包内字节差异/缺失均0；ELK许可证SHA与vendor均为 `89591d45…3c1617`。只做轻量本机输入审计，编译/单测/大图仍在远端；未因仅添加可选C++验收脚本而重复构建离线包。

### 最终冻结提交 b6eb5ab4

本chat的回归与指纹守卫已提交 `b6eb5ab41bba7757803d54f5902d15525031321a`，与 `32729e20` 相比只有本文、计划、工作日志和两个验收测试文件变化，产品runtime完全相同。完整npm中使用的Overview测试SHA与提交一致。最终独立目录为 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_integrated_verify_20261212_b6eb5ab4`，以下最终日志相对此目录。

导出使用 `git -c core.autocrlf=false -c core.eol=lf archive`，防止Windows Git默认导出给C++附加CRLF；构建前已核对提取器字节SHA与Git blob完全相同。C++提取器仍为 `55c5c742…162c`、原benchmark仍为 `2eac4bf3…df600f`、Overview测试仍为 `5e8de593…ecc309`；未从并行未提交工作区复制源文件。

| 最终门禁 | 结果 | 日志/产物 |
| --- | --- | --- |
| Release SDK构建/CTest | 零warning；4/4，1.23s | `dc_runs/final-build.log`、`final-ctest.log` |
| 默认已提交Python DTO对照 | 7/7，无临时oracle override；converter SHA `ae2609f1…bbe8` | `dc_runs/final-alias.log`、`alias-runs-PXTnHk` |
| alias/长信号预算 | 512MiB cap内合法2048run成功；超大展开原异常1条/旧revision1保留；peak168752/35528KiB | `dc_runs/final-budget.log`、`final-long-signal.log` |
| 真实C++插件浏览器 | 同pass DTO/IR、50混合workers+20publish、Pin双向、Snapshots1/5 SVG+Canvas29/42nodes、真busy/stale保留Compare；原stack/实际JSONL36行、secret0/sourceFileRequests0 | `dc_runs/final-browser.log`、`run-Wb9IMA/browser/` |
| Overview真实浏览器 | mount/focus原异常stack/cause、Log详情/JSONL exactly1、Single/Compare旧图与history；4.91s、exit0 | `dc_runs/final-overview-browser.log` |
| 全节点mapped单轮 | 47/47，failed0、violations0/120，原45000ms，max17565ms、maxHeap832MiB；无重试 | `dc_runs/final-mapped.log` |
| 默认规模benchmark | native-layered，1024/4096/8192各3次取median，全部routed/violations0；layout363.9/1607.8/5027.3ms，pipeline495.2/1989.0/5780.2ms | `dc_runs/final-benchmark.log` |

上述产品门禁均exit0，provider均为默认AnchorLayered（`native-layered`），完整节点、不设active override。Root已查看最终Canvas Compare与Overview截图，确认图形/连线实际完成呈现。所有测试进程退出后再开始最终严格5轮；本节产物不会覆盖旧基线或旧失败。

最终插件SHA `871de42fc4364624236a9178922215a1c973cf54552b7dcceefe372ddf98f864`，与专用alias构建一致。五轮在固定提交与固定5文件Python基线下进行，原始未达标结果记录于下节。

## b6eb5ab4 最终五轮：未达标，保留全部失败

`dc_runs/phase4_yosys_cpp_plugin/repetitions-5JftgO/acceptance.json` 记录完整五轮，批次exit1；所有原始query/publish各20样本、nearest-rank p50/p95、SHA及干净退出由独立reviewer重算一致。没有中断、重试、筛选或改变门槛。

| 轮次 | C++查询p50/p95 ms | Python查询p50/p95 ms | p50改善 | 严格>50% |
| --- | --- | --- | --- | --- |
| 1 | 51.68 / 69.93 | 112.24 / 133.09 | 53.96% | PASS |
| 2 | 53.05 / 70.55 | 111.27 / 147.00 | 52.33% | PASS |
| 3 | 58.05 / 66.57 | 109.81 / 150.77 | 47.14% | FAIL |
| 4 | 58.37 / 63.80 | 112.96 / 142.39 | 48.33% | FAIL |
| 5 | 61.45 / 68.65 | 118.69 / 144.58 | 48.23% | FAIL |

原始目录依次 `benchmark-iOyvme`、`benchmark-ruzsbn`、`benchmark-2bYAfd`、`benchmark-M2Tv47`、`benchmark-JAzGwa`。同一input/payload守卫通过，C++/Python bytes3335031/3335184，canonical3334985；96CPU，1min load总范围2.03–5.06。CPP warm RSS294092–295392KiB，发布后305116–306076KiB；没有内存优势声明。

此结果不能归罪负载或由历史高负载通过代替；旧批次的Python源码/载荷和环境也不同。下一步只优化共享JSON Quote的连续无转义字节写入，保持全部UTF8/UTF16扫描、字节与值数预算、取消和日志owner；先验证等价和实测成本，再重新冻结完整5轮。

## 47设计三阶段完整矩阵：两轮282/282通过

用户指出本轮遗漏既有扩展门禁后，核对[三阶段报告](../reports/netlist_stage_regression.md)确认：47设计 × `proc/coarse/mapped` = 141阶段输入，分别Bus/Bits共282严格profiles。前文47/47仅属于旧mapped入口，不替代该矩阵。

在冻结b6目录执行原 `npm run test:netlist-stages`，复用2026-12-08固定manifest（SHA `0b80059254ccd2db2aa21e49e57eb3c4d16cbebe952bcbf345e4f79ed3ba2e86`），不重综合、不改输入；runner核对全部输入/RTL/库/工具SHA。默认AnchorLayered、Whole完整图、Bus/Bits、原45000ms、strict路由/源IR不变/完整SVG、禁止fallback，不设 `--cases`。日志 `dc_runs/final-stage-matrix.log`，完整结果写 `dc_runs/final-stage-matrix.json` 与同源失败JSONL；执行期间不启动正式性能五轮。

| 冻结产品源码 | 设计/输入/唯一profiles | 阶段与模式 | 严格结果 | 最大profile / 总耗时 |
| --- | --- | --- | --- | --- |
| `b6eb5ab4` | 47 / 141 / 282 | proc/coarse/mapped各94，Bus/Bits各141 | 282/282，全部routed，violations0，失败JSONL0bytes | 21548ms / 663.29s |
| `2ae59310` | 47 / 141 / 282 | proc/coarse/mapped各94，Bus/Bits各141 | 282/282，全部routed，violations0，失败JSONL0bytes | 23247ms / 681.74s |

第二轮是因为期间另一个chat提交了6处网表/渲染运行时变化。独立新目录为 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_product_verify_20261212_2ae59310`，结果为 `dc_runs/latest-stage-matrix.{log,json,jsonl,exitcode}`。Root逐行复核两份原始JSON的282个唯一组合、worker退出码/超时标记/模式/阶段/路由与零违规，全部一致；两轮都无过滤、重试或fallback，manifest结束前后SHA不变。

同新目录完整单测3574 PASS/0 FAIL/1平台SKIP（75.41s），Overview三文件19/19（1.67s）；架构554 modules/1529 edges、缺失/跨层/环均0，文档1555 links/0 missing。真实Overview浏览器4.92s通过原异常stack/cause、Log详情与JSONL exactly1、Single/Compare保图/history。产物 `dc_runs/latest-{unit,overview,architecture,docs,overview-browser}.*`。全部自有进程退出后才允许正式性能测量。`6fe90843` 相比此提交仅改变4个隔离C++文件，所以产品runtime与完整矩阵来源相同。

## 继续编码优化与候选 6fe90843

- 真实同3335031-byte DTO的短profile表明standalone bulk Quote只改善约3%，不能直接代替实际.so。实际宿主fetch分段包含约15ms的V8 JSON.parse，raw首字节等待主要在响应前；未见明显40ms TCP尾部停顿，未据此改HTTP/TCP参数。
- objdump发现原.so的Json::Encode七个递归调用均走PLT，standalone直连。仅在host-free core设置 `VISIBILITY_INLINES_HIDDEN` 后，七处均本地绑定；全部302个SDK/host符号及RTTI/vtable集合保持不变，SDK target编译属性未改。短ABBA方向有改善，但各分段有噪声，不据此宣称已稳定达标。
- 正式组合只包含连续无转义字节bulk append和core内联隐藏；不改原UTF8/UTF16扫描、escaping字节、任何预算、取消检查或原异常owner，不增加响应正文缓存/COW。新增32个control固定输出、Unicode极值/非法UTF8、65536 ASCII与32768 emoji精确UTF16上界的值/key/投影回归。
- 两轮独立源码/导出审查、Release4/4（1.22s）、ASan/UBSan4/4（10.80s）、TSan4/4（30.00s）与Root独立Release4/4（1.32s）通过，零warning；普通30/sanitizer120设置未改。全部证据在b6目录 `dc_runs/encoder-final-*` 与 `encoder-final-verification.json`。

候选源码已提交 `6fe908438fa6741eb91b6f96f49d90912200c63a`，新干净副本 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_integrated_verify_20261212_6fe90843`。CMake SHA `13d7aeed…19add`，Json SHA `d507a01d…6aa02`，插件SHA `86a9ba6f888b3665504203f78f3591eed02a385989c33372aaf88981f5a3a5c4`。

新副本Release零warning、CTest4/4（1.34s，原复制/完成后取消样本均0ms）、默认已提交Python oracle7/7、两预算smoke与原生宿主阶段通过。完整浏览器首次 `run-A0hzxB` 在 `Lazy specialized module graph` 的RPC观测门超时，原日志/截图/异常和clean host退出保留于 `dc_runs/new-final-verification.json`。现场UI已位于正确特化模块、Ready且有布局完成日志；原collector在response.json成功后才保存scope，并吞掉所有观测异常，因此修测试观测而非放宽时限或改产品。正式五轮在其它远端进程退出后独立测量，见下节；观测修正继续保留真实当前revision/module/HTTP200与已完成UI、真实busy/stale错误码、取消隔离和原异常JSONL，单独复验。

## 6fe90843 正式连续五轮：5/5严格通过

所有自有远端构建、矩阵和浏览器进程退出后，在上节干净目录固定原脚本、插件和五份Python源码执行新批次，未重试、筛样或绑定CPU/改变优先级。开始/结束为2026-12-12 03:24:48–03:27:00 UTC，批次exit0。查询仍包含完整HTTP→客户端JSON parse，不用分段profile代替。

| 轮次/原始目录 | C++查询p50/p95 ms | Python查询p50/p95 ms | 查询p50改善 | C++/Python发布p50 ms |
| --- | --- | --- | --- | --- |
| 1 `benchmark-KeHlFs` | 52.715 / 64.452 | 105.947 / 146.654 | 50.243733% | 69.177 / 535.679 |
| 2 `benchmark-4VrXRQ` | 52.824 / 69.074 | 114.771 / 141.169 | 53.974782% | 66.808 / 543.513 |
| 3 `benchmark-c56ljx` | 48.040 / 62.885 | 107.051 / 142.315 | 55.123847% | 70.900 / 532.676 |
| 4 `benchmark-xT4Fdj` | 49.657 / 59.900 | 108.329 / 130.265 | 54.161251% | 71.392 / 532.276 |
| 5 `benchmark-K9QUa4` | 51.132 / 65.733 | 105.715 / 139.256 | 51.632706% | 66.846 / 528.017 |

- 汇总为 `dc_runs/phase4_yosys_cpp_plugin/repetitions-wHpFjE/acceptance.json`，命令输出 `dc_runs/encoder-official-five.log`。每轮原始query/publish双方各20样本（每轮80数值）和完整退出结果均保留；两位reviewer及root独立从第10/19排序样本重算p50/p95，原始JSON的SHA与汇总逐项相同。
- 原脚本仍为 `2eac4bf3…df600f`，实际插件仍为 `86a9ba6f…a5c4`；5份Python实际SHA均匹配守卫，DTO仍为 `ae2609f1…bbe8`。双方1024cells/16真实保留版/3预热/20次交错、C++1GiB目录预算、完整DTO对照/FIFO不变；input SHA均为 `c503a073…a3b80`，canonical3334985bytes、C++3335031/Python3335184bytes。
- 96逻辑CPU，1min load总范围2.02–3.06。CPP warm RSS302272–302480KiB、发布后319168–319376KiB；Python进程树warm139904–142360KiB、发布后134312–139460KiB。无正文缓存，也不宣称内存降低。
- 最小裕量为第一轮0.243733个百分点，等价C++低于Python一半约0.258228ms。按预先固定的“五轮每轮严格>50%”门禁通过，不能推导未来任意负载/设计都保持此幅度；内部仓仍须在自己的真实样本上复测。旧首轮和b6未达标批次均不覆盖。

性能批次结束后才恢复浏览器collector的focused和真实UI复验；这部分验收脚本改动不进入原benchmark，也未重编或替换上述插件。

## 浏览器观测修复：双轮审查、复测与提交

首个修正 `36e0f3cc` 同步保存request scope/HTTP状态，再等待CDP body和真实transport终态；精确取消/错误/ID隔离、原异常stack/cause/安全JSONL和sink失败的15项focused两遍通过。真实集成继续暴露了两个测试假设错误，全部失败保留：

- `run-X4ECB2`、`run-uXjU38` 的literal Ready等待失败。正常导入最终文案为`Loaded …4 module(s)`，renderer命令则显示`Renderer preference: svg`；字面Ready不代表导入完成契约。最终使用原fixture节点、已完成绘制、可见几何、live busy=false和formal design info的精确providerScope；子模块导航仍保留原Ready验证，不放宽任何时限。
- `run-wdGC8h` 新增的清理前快照证明，部分CDP请求在测试收尾前已显示取消，但真实产品已读取完整DTO、通过codec/scope并发布正确图。不能把这些行改成RPC成功，也不能随机重跑直到CDP可读。新增测试侧被动tap，只观察产品原fetch及原reader.read的自然EOF、字节数和真实JSON-RPC小摘要，不clone/tee、不发额外RPC、不额外读取流，不将正文/DTO/headers写入记录。

最终修正 `613275d7` 把事实分开：图的消费证明要求同一typed request ID、实际HTTP200、自然EOF、有效JSON-RPC结果envelope及精确design/revision/module，再与已提交UI几何/作用域核对；definition预加载的RPC path=[]和UI u_left路径分别核对。busy/stale只从同请求的真实消费envelope或实际CDP body读取错误码，含code0反例；取消或未知正文不能充当成功。CDP取消行保持原状态。

第一轮检视修复literal状态假设、请求scope漏记和终态竞态；第二轮独立检视修复原CDP异常/cause丢失、公共65536字符ID与4096日志截断混用、恶意getter/function/cycle诊断预算、消费者取消制造done，以及跨请求旧错误码混入。seal阻止新观测，既有reader和binding有界drain；同ID自然EOF可以停止未结束的CDP观测并标`stopped/consumer-eof-observed`，不改实际请求或宣称RPC成功，迟到拒绝仍被消费。两轮现场没有触发此stop分支，其行为由focused反例覆盖。

| 验收 | 第一轮 | 第二轮/提交后 |
| --- | --- | --- |
| 原生Response/ReadableStream tap | 14/14，139.11ms | 14/14，148.99ms |
| 联合focused：RPC18+原生14 | 32/32，140.87ms | 32/32，142.35ms |
| 完整真实插件/浏览器 | `run-HNfuFa`，exit0 | `run-ry7aL7`，exit0 |
| 页面与原诊断 | Pin u_left/a双向、Snapshots1/5 SVG/Canvas29/42nodes、真busy/stale保图、JSONL39/secret0/source0 | 全部同样通过；host code0/signal=null/forced=false |

以上日志相对6fe目录：`dc_runs/fetch-observer-focused-{2,3}.log`、`observer-combined-root-focused.log`、`observer-postcommit-focused.log`、`observer-consumer-browser-{1,2}.log`；浏览器完整产物在各run的`browser/`。两轮各24headers/22自然EOF，原真实AbortError和cancelRequest消费取消均未用于正向证明；pending0、observer-warning0。根/特化模块分别40294/72609bytes，两轮busy=-32003/PROVIDER_BUSY、stale=-32005/STALE_REVISION，实际CDP可读body与消费摘要完全相符。Root查看最终Canvas Compare/Overview截图并逐项核对原始JSON，两位reviewer独立复核完成。

首次原生focused `fetch-observer-focused-1.log` 的13/14失败也保留：VM mock错误返回Node-realm fetch promise，改为真实page-realm模型后序列化安装/绑定drain通过，未修改tap算法以绕过问题。初版15项、后续16/18项及原浏览器失败均留档，不把最终通过写成所有历史尝试都通过。

复现源码组合为：从 `6fe90843` 导出完整源码，仅将 `cpp_plugin/tests/browser_e2e.mjs` 与 `browser_{rpc,fetch}_observer{,.test}.mjs` 这五份验收文件替换为 `613275d7` 的Git blob；不把整个613提交的并行frontend runtime当成已验证的2ae版本。五文件SHA保存在 `dc_runs/observer-613275d7.sha256`，提交后逐项`sha256sum -c`通过；原benchmark、五份Python源码和插件仍与正式五轮的指纹一致。所有原始构建、日志和大产物留服务器，可选C++验收代码不进入默认发布输入，未推送。

最终文档检查1556 links/0 missing，示例README另查9个相对链接/0 missing（工具不验证外部URL与anchors）；日志 `dc_runs/closeout-{docs-check,readme-links}.log`。Root对两轮原始消费ID/结果/errorcode、取消不变与宿主退出的汇总为 `dc_runs/final-closeout-audit.json`，它不替代各原始报告。最终仅本任务文档与可选示例提交，工作区其它活跃frontend改动保留。
