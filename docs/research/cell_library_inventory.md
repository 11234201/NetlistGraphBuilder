# 既有 Liberty 库盘点与内置 Cell 目录

日期：2026-11-30。此次使用已有库文件，生成精确 cell 名称对应的最小接口与输出依赖事实，供未加载 Liberty 的网表识别和 Show Path 使用。原始工艺库、函数表达式、timing/power 表和第三方解析器实现均未加入运行时或发布包。

## 2026-12-01 发布来源更新

当前发布目录为 **2,879 个精确类型**。GSCLib 3.0 的 38 个类型因实际文件的个人/课堂及非商业条件被排除；下文 2026-11-30 的 2,917 类型统计、oracle 和综合验证是历史证据，不代表更新后的发布集合。原始 GPT case、布局快照及其测量数据保持不变。

Nangate45 保留其独立许可，不以外层 OpenROAD/ORFS 的 Apache 标签代替。其[独立许可文本](https://github.com/OpenTimer/OpenTimer/blob/master/licenses/nangate-45nm.license)及其他保留来源的声明已随 [catalog notice](../../src/infer/builtin_cell_catalog_notice.txt)分发；Nangate 是带自身条件的公开库，并非 Apache/BSD 库。没有改名或删除上游署名。

本轮 SSH 握手超时，原始库位于不可达服务器，因此使用同一生成器的 `selectBuiltinCellCatalogFamilies` 从已验证、已按语义合并的目录中按来源收窄，再由 `serializeBuiltinCellCatalog` 重新生成。保留项的接口、类别和依赖事实逐字段不变，合并项只保留准入来源；不新增事实，不恢复旧冲突条目，也不宣称重跑了原始库解析或独立 oracle。旧目录 SHA、原 manifest/report SHA、当前来源集合、重新统计及产物 SHA 在[来源清单](cell_library_inventory_sources.json)的 `releaseAdmission` 中记录；本地旧目录仅存于 ignored 的本轮验证目录。

从原始库复现时，对清单中 `includeBuiltin: false` 的来源保持排除。历史 `summary.validated` 与 `families` 不回写为新的实验结果；当前覆盖统计以 `releaseAdmission` 为准。

工具为[库存生成器](../../tools/inventory_cell_libraries.mjs)和[开发期接口抽取器](../../tools/extract_liberty_interfaces.mjs)，生成物为[内置目录数据](../../src/infer/builtin_cell_catalog_data.js)。小型[来源与校验和清单](cell_library_inventory_sources.json)记录实际输入、原始与解压内容 SHA-256、抽取产物 SHA-256、分类汇总及来源证据，不重复保存全部 cell。

## 统计范围与计数口径

| 范围 | 文件/条目 | 去重与类型数 | 含义 |
| --- | ---: | --- | --- |
| 远端既有外部源码目录候选扫描 | 898 | 766 个文件发现 `library(...)` 声明，内容去重 210 个 blob | 包含多个 OpenROAD/OpenSTA 副本、Open3DBench、测试库及文件别名；仅核对声明并计算哈希，**不表示全部通过解析或准入** |
| 未发现 Liberty 声明的候选 | 132 | — | ngspice、cktso、abc 等目录中的 `.lib` 文件不能仅凭扩展名计为 Liberty |
| 选定的实际输入 | 64 | 55 个标准库文件、9 个 test/macro 文件 | 包含另行核对的本地 IWLS05 GSCLib；该文件不在前述远端 898 个候选中 |
| 完成结构解析的最终输入 | 57 | 7,142 个定义、2,952 个精确类型、53 个最终输入内容 blob | 包含 55 个标准库文件和 2 个用于盘点但排除出目录的 test/macro 文件；21 个标准库文件经接口抽取后解析 |
| 内置目录 | 55 个标准库输入 | **2,917 个精确类型** | PVT 与来源副本按语义合并；同名语义冲突 0，未支持类型 0 |
| 已解析但排除的测试类型 | 2 个文件 | 35 个精确类型 | IHP dummy I/O 26 个、Nangate fake macros 9 个；不进入内置目录 |
| 未纳入最终解析集合的测试文件 | 7 | — | fake RAM 文件的省略分号语法被现有 reader 拒绝，保留失败证据，不作为标准库覆盖率分母 |

`definitions` 逐文件累计，包含重复角与副本；`uniqueExactTypes` 按精确名称去重。55 个标准库原始输入实际为 51 个内容 blob；上表 53 个最终输入 blob 包含开发期接口抽取产物及 2 个测试文件，不能与原始内容哈希混为一谈。记录完整的名称和大小写，不按前缀、drive strength 或近似名称合并。

全候选扫描的 210 个唯一内容并未全部解析。额外 OpenROAD/OpenSTA 版本及 Open3DBench 等来源仅进入库存候选，尚未验证的来源不会自动扩大内置目录。

## 每个库族的独立类型

下表类别均按库族内精确类型去重，**不重复累计 PVT**。ASAP7 与 augmented 中有同名同语义类型，因此跨库族列不可直接相加得到全局目录总数。Nangate45 包含带 `_L` 后缀的 LVT 变体。

| 库族 | 文件 | 精确类型 | 基本门 | 复杂组合 | 多输出 | 常量 | DFF | latch | clock-gate | 三态/双向 | 物理 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| ASAP7 | 23 | 606 | 258 | 237 | 6 | 6 | 51 | 18 | 30 | 0 | 0 |
| ASAP7-augmented | 11 | 925 | 925 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| GF180 | 1 | 229 | 95 | 42 | 6 | 2 | 36 | 12 | 6 | 15 | 15 |
| GSCLib 3.0 | 1 | 38 | 21 | 5 | 2 | 0 | 3 | 2 | 0 | 5 | 0 |
| GT2 | 1 | 72 | 39 | 24 | 0 | 2 | 3 | 0 | 0 | 0 | 4 |
| IHP SG13G2 | 5 | 84 | 39 | 13 | 0 | 2 | 9 | 5 | 2 | 7 | 7 |
| Nangate45 | 7 | 269 | 114 | 62 | 4 | 4 | 32 | 10 | 16 | 12 | 15 |
| SKY130 HD | 4 | 428 | 121 | 202 | 9 | 2 | 45 | 18 | 6 | 13 | 12 |
| SKY130 HS | 2 | 377 | 89 | 193 | 11 | 1 | 45 | 17 | 6 | 12 | 3 |
| 全局合并目录 | 55 | **2,917** | **1,590** | **778** | **38** | **19** | **224** | **82** | **66** | **64** | **56** |

全局 2,425 个组合类型均有逐输出依赖；372 个时序类型、64 个三态/双向类型和 56 个物理类型具有明确边界。复杂组合类型可继续使用矩形符号，其 `kind: "blackbox"` 不等于未知连接关系；`status/category/outputs` 独立描述分析语义。

常量输出的依赖是空数组。多输出单元逐个解释 function，不把所有输入统一连接到所有输出。本次真实库的 38 个多输出类型恰好各输出依赖集合相同，不能用它们声称验证了差异输出；该行为另由不同输出依赖集合的构造反例验证。

## 提取、去重与保守边界

生成器先对文件字节和解压内容计算 SHA-256，每个唯一内容只解析一次，复用现有 Liberty parser/model/function。每个输出在有界真值枚举中计算真正影响其取值的输入；不同写法的等价函数可合并，AND 与 OR 等依赖相同、逻辑不同的函数不能合并。语义签名还覆盖引脚接口、顺序属性、`three_state`、bus，以及 opaque `statetable/memory` 内容指纹。

同名语义冲突跨全部已解析输入检查，包括 `includeBuiltin: false` 的来源。冲突类型不写入目录，另导出 `builtinCellConflicts` 防止运行时回退规则重新误认。当前冲突数为 0。每条事实保留 `sourceFamilies`，生成模块另记录 manifest/report SHA-256。

时序、锁存器、时钟门控、三态/双向、macro 与缺失函数不会自动获得组合穿透关系。Nangate 的 CLKGATE 使用 `statetable` 和 `clock_gating_integrated_cell` 明确识别为时钟门控。天线、二极管、bleeder 的物理类别必须同时符合已核对库族名称或 footprint、纯输入接口、无 bus/state；任意无输出单元不会因此被归为 physical。

生产 reader 的 64 MiB 限制及默认 8 变量 function 预算保持不变。库存生成器显式使用最多 12 变量、4,096 行真值的开发期预算，因此本次 18 个 ASAP7 九输入 AO333/AOI333/OA333/OAI333 类型可以确定为复杂组合逻辑。13 变量仍被拒绝；不引入无界等价搜索。

初次直接读取选定的 64 个文件，36 个成功、28 个失败。其中 21 个标准库失败已用接口抽取补齐：

- 3 个 SKY130 文件超过 64 MiB：HD fast、HS typical 及 HS typical 的同内容别名。流式抽取后 HD 保留 428 cells，接口 217,322 B；HS 每份保留 377 cells，接口 198,092 B。
- 18 个 ASAP7 INVBUF 文件（7 个原库、11 个 augmented）在 `area` 等非接口属性处省略分号。抽取器只对丢弃的非接口属性允许换行终止，保留的 function、顺序、三态和 statetable 文本不通过改写“修正”。

抽取过程记录原始、解压、接口三种哈希；保留 cell/pin/pg_pin、type/bus、ff/latch、statetable/memory 与分类所需元属性。提取产物继续通过原生产 parser/model 验证，最大输出仍受 64 MiB 约束。原库和抽取文件只留在开发环境；没有扩大浏览器导入预算，也没有改变 Simple。

## 来源与许可证证据

| 库族 | 实际核对的证据 |
| --- | --- |
| Nangate45 | 实际文件头为 Nangate 2004–2011 版权及单独 License Agreement/使用限制说明；**不能以外层 ORFS/platform 的 Apache 许可证替代**。历史固定输入对应 ORFS `f34d4d9cde545e629985b36813b8cc9a75b0cdcc`，见[配对验证](liberty_synthesis_validation.md) |
| IHP SG13G2 | 实际文件头为 IHP PDK Authors 2024、Apache-2.0；历史固定输入对应 IHP `5e6d592e4002946a4616f798c357f0f3c06cf3b6` |
| ASAP7 | 所查实际文件头为 Clark/Vashishtha/Arizona State University 2020、BSD-3-Clause；augmented 作为独立来源族记录 |
| GF180 | 实际压缩文件头为 GlobalFoundries PDK Authors 2022、Apache-2.0 |
| GT2 | 实际压缩文件头为 Jang/Kumar/Naeemi/Georgia Institute of Technology 2025、BSD-3-Clause；此项在首轮 manifest 记录 `unverified` 后补核对 |
| SKY130 HD/HS | OpenROAD 文件本身没有许可证前言；官方 [HD cell 源文件](https://github.com/google/skywater-pdk-libs-sky130_fd_sc_hd/blob/main/cells/buf/sky130_fd_sc_hd__buf_1.v)及 [HS 上游仓库](https://github.com/google/skywater-pdk-libs-sky130_fd_sc_hs)提供 Apache-2.0 来源证据；既有文件另外以 SHA 锁定 |
| GSCLib 3.0 | `iwls05/library/README` 记录 180 nm Generic Library，下载自 Cadence CRETE；实际库头为 Cadence 2003，包含个人/课堂、非商业获利及保留声明的条件。**不以 hdl-benchmarks 根 Apache-2.0 许可证替代具体文件声明** |

现有 OpenROAD 目录没有 `.git` 元数据，不推测其 commit。来源清单按实际相对路径和哈希记录；版本副本不等于新的语义类型。上述内容记录已见到的许可证证据，不将仓库标签扩展为对所有文件的统一再分发授权。此变更不分发原库、接口抽取文件或完整函数表，仅包含最小名称、方向、角色、类别和依赖事实；独立 oracle 依赖只用于开发验证。

## 复现与失败证据

在 Linux 开发工作区准备库文件，并按[来源清单](cell_library_inventory_sources.json)核对原始/内容 SHA。`collection=libraries` 和 `collection=cases` 是两个可配置数据根，不指向某个固定用户目录。JSON 中 `path` 相对相应数据根；同一名字的不同库角必须分别入清单。

示例 manifest（`path` 相对 manifest 文件所在目录解析）：

```json
{
  "libraries": [
    {
      "family": "IHP-SG13G2",
      "path": "libraries/ihp_typ.lib",
      "includeBuiltin": true,
      "license": "Apache-2.0"
    },
    {
      "family": "SKY130-HS",
      "path": "interfaces/sky130_hs.lib",
      "includeBuiltin": true,
      "source": { "extraction": { "originalSha256": "核对后的原文件哈希" } }
    },
    {
      "family": "synthetic-test",
      "path": "libraries/fake_macros.lib",
      "includeBuiltin": false,
      "inventoryClass": "test-or-macro"
    }
  ]
}
```

实际全量复现使用清单中 57 个已验证来源，按各自 `validation` 选择直接读取或先抽取；7 个 `excluded-test-reader-failure` 来源单独留在失败库存。对需要抽取的来源，使用抽取器产出的 `.json` 元数据填充 manifest 的 `source.extraction`，不手写原文件哈希或省略来源。

```sh
# 下列路径是工作区内示例，先准备对应输入和输出目录。
node tools/extract_liberty_interfaces.mjs \
  dc_runs/cell_inventory/libraries/sky130_hs.lib \
  dc_runs/cell_inventory/interfaces/sky130_hs.lib

node tools/inventory_cell_libraries.mjs \
  --manifest dc_runs/cell_inventory/manifest.json \
  --output dc_runs/cell_inventory/report.json \
  --catalog dc_runs/cell_inventory/builtin_cell_catalog.js

node --test tests/unit/cell_library_inventory.test.js \
  tests/unit/liberty_interface_extraction.test.js
```

生成器失败返回非零及有界 Process Log 结构化诊断，保留原始 `error`、文件与 family。任一输入解析失败时不覆盖原有 catalog；失败报告仍可写出。正常空库存不产出错误日志。同名冲突是明确的部分结果和 warning，冲突列表同时进入报告与生成模块。

本次完整开发证据位于工作区的 `dc_runs/cell_inventory/`：`candidate_index.json` 为全候选哈希清单；`report.json` 保留首轮 28 个失败；`interfaces/manifest.json` 记录 21 个抽取来源；`complete_manifest.json`、`complete_report.json`、`builtin_cell_catalog.js` 是最终生成输入、统计与产物。校验和已收录于来源 JSON。这里的 manifest/report 哈希记录本次实际文件，跨机器重新生成时绝对路径元数据可能不同，须分别核对来源内容哈希和最终事实，不能只比较报告文本哈希。

## 验证范围

库存工具 7 条聚焦测试已在 Linux 通过，覆盖压缩/内容去重、等价函数合并、不同逻辑与时序/三态/statetable 冲突、逐输出依赖、常量、元属性不误读 timing/注释、开发期预算、明确物理接口、空结果与失败日志/旧产物保留。接口抽取器的分块、预算、gzip 哈希和失败保护测试通过。21 个抽取来源的 4,119 条主接口 function/three_state/ff/latch/statetable 原文表达式逐字节指纹一致；原库的辅助 `test_cell` 视图单独排除，与运行时结构 reader 的主 cell 边界相同。

实际产品与独立语义验收结果：

- 最终 `npm test` 为 2,044 pass、0 fail、1 skipped（Darwin 专属集成）；架构检查 432 modules、1,083 edges、零未解析依赖/越界/环，文档检查 1,117 links、missing 0。Cell Config 预填与实际识别保持一致，Simple 编辑器使用旧默认；打开或查询不会自动保存推断结果。
- 复用已有 94 个综合用例，共 106,324 个实例、56 种类型全部命中 builtin，未落回未知或命名规则；422,000 个引脚、303,731 条连线与 Yosys 参考方向/连线一致。
- 11,014 个输出遵守每次最多 32 个端点的预算，分 380 批查询，全部 complete；节点、边、起点与层级和显式 Liberty 附件的结果一致。54 种组合类型的内部 cell/output-pin 终点结果一致。
- 独立 `liberty-parser 0.0.29` 与 `SymPy 1.14` 核对 10 个代表库、1,264 个类型、9,240 个引脚（含电源）、999 个输出依赖、413 个基本门及 18,977 行真值，零缺失、零差异。Nangate135/IHP84/GSC38 直接解析原始库；SKY130 HD/HS 全接口和 ASAP7 INVBUF 使用已证明原文保真的抽取文件，ASAP7 AO/OA/SIMPLE/SEQ 使用原库。该证据覆盖代表库，不冒称对全部 2,917 类型做了独立 oracle。
- 浏览器验证 Single/Compare、无库 IHP/AOI 组合链、SOP cell/pin/net 等价终点、取消/失败保留旧图、警告详情与 JSONL/SVG 导出均通过。
- 默认 `native-layered`、`MAPPED_CASE_NO_COLLAPSE=1` 的 47 个 mapped case 全部通过，硬违规 0；1,024/4,096/8,192 cell benchmark 均 routed、违规 0。
- SOP001、SOP002、IHP 的 Whole/Focused 共 6 个场景，对照修改前版本，Simple 的 full/source/auto/render graph 逐字段相同；仅剔除两次运行必然不同的 `elapsedMs/deltaMs/phaseElapsedMs` 测时字段，不更新几何或策略期望。
- Windows 离线包 `NetlistGraphBuilder-v1.7.2-win-x64-cell-coverage-20261130.zip` 构建与启动 smoke check 通过；包内 434 个源码文件哈希与当前工作区一致，ELK license 和目录来源说明保留。完整测试在 Linux 执行，Windows 构建使用 `-SkipTests`，未重复本地全套负载。

完整脚本、报告和日志保存在远程独立工作区 `/home/wzh/my_code/netlistGraphBuilder-cell-coverage-20261130/dc_runs/cell_inventory/`。独立结果为 `independent_oracle_comparison.json`、`synthesis_builtin_coverage_final.json`，抽取表达式证据为 `interfaces/expression-preservation.json`。本地只保留小型摘要于忽略目录 `dc_runs/cell_coverage_20261130/`；原始库、综合中间物和完整日志留在服务器。
