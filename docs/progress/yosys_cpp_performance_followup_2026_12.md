# C++ Provider 性能与 Overview 两项例外收口记录

日期：2026-12-12。执行步骤见[计划](../plans/yosys_cpp_performance_followup_2026_12.md)；[首轮历史例外](yosys_cpp_plugin_execution_2026_12.md)原样保留。远端根目录为 `/home/wzh/my_code/netlistGraphBuilder/yosys_cpp_perf_followup_20261212`，以下产物路径均相对此目录。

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

## 原因与实现

真实1024cell/3150711bytes DTO 的20样本诊断表明：ScopedModule copy约23.53ms，Handle约24.57ms（已包含copy，不能相加），Dump32.06ms，释放12.42ms。Callgrind三次缓存查询的指令归因显示Encode44.24%，分配/释放约16%及map操作；不把仪器耗时当延迟验收。

HTTP改用共享请求生命周期的 `HandleEncoded`：完整模块查询 pin 不可变快照，对 occurrence/root 字段作窄投影，直接由原Encoder编码完整 envelope；不复制再析构整份树、不加文本缓存或全局COW。保留完整值数/深度/UTF-16/字节预算、转义、作用域验证和原异常 once 日志。版本句柄与取消登记一直保留到编码完成，cleanup后再确认取消。

候选分段 HandleEncoded34.92ms（仍含完整编码），socket完整收包88.02→35.89ms。这些阶段数字不含客户端JSON parse，只解释优化机制；上表才是最终性能验收。

## 代码检视与回归

- 两轮独立检视覆盖快照生命周期、只读投影、同预算、取消竞态、错误ID/原异常及日志去重；无未解决阻碍。
- 新增 EncodedQueryTests：新旧接口逐字节/解析等价、scope/occurrence/includeLeafCells=false、四预算、淘汰句柄和在途取消；HttpTests核对编码错误owner/原异常/exactly一次记录。
- Release4/4（3.76s）、ASan/UBSan4/4（26.28s）、TSan4/4（79.06s），编译零警告。日志 `dc_runs/ypf02-{build,ctest,asan-ctest,tsan-ctest}.log`。
- 实际综合/协议/50路持续混合查询与20次发布通过；完整浏览器 `run-dCzc0g` 验证懒加载、Overview、参数化Pin双向、SVG/Canvas历史Compare、真busy/stale保图、Log详情与JSONL38rows/secret0。原始产物 `dc_runs/phase4_yosys_cpp_plugin/run-dCzc0g/`。

## Overview：等待已提交版本后正式验收

用户明确指定另一活跃chat先提交，本chat不覆盖或暂存其源码。原样新隔离基线52.43ms，原50ms阈值失败；CPU profile显示三次访问前仍建立完整 signal query/immutable/interval 索引。

外部候选只读 hash `590bd9b06cd23440d2c1cccf6c6b7f9864b698a14eca79fa3bf84e9800794f21`，物理槽证据可以直接证明完整源范围时避免全量索引，否则回退原查询。只读独立审查未见错误归并/未知方向绕过；2013nodes/2057edges的8次cold三visit为18.44/7.46/4.98/4.07/26.06/4.17/3.34/3.13ms，隔离重定向imports的focused11/11。产物 `dc_runs/overview_profile/`。

以上是阶段证据，不能替代对方提交后的原测试和完整套件。YPF-01仍未正式签收，待提交后由本chat继续验收/必要修复。
