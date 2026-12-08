# 综合映射网表回归用例（Mapped Netlist Fixtures）

本目录下的 **47 个门级结构化 Verilog 用例**的原始 RTL 由 GPT 生成（用户于 2026-12-01 确认），历史流程归类为 Local Resyn 基准测试集，并通过 **Yosys 0.53** 配合 **Nangate Open Cell Library** 综合映射生成。仓库仅纳入映射后的 `.v` 网表文件与稳定测试脚本；综合过程日志、JSON 中间产物与性能基准报告均保存在已忽略的 `dc_runs/` 目录中。

本次样例来源整理保留全部 47 个网表、case ID 及其布局快照；原始 RTL、约束与历史性能记录也不因目录标签而删除。

同一批 RTL 的三阶段回归另由 `tools/synthesize_netlist_stages.py` 生成，保留过程转换后
(`proc`)、techmap 前粗粒度优化后 (`coarse`) 和库映射后 (`mapped`) 共 141 个输入。
`npm run test:netlist-stages -- --manifest=<manifest.json> --report=<report.json>` 对照每阶段的
Yosys JSON 校验位宽、参数和逐位连接，并在 Bus/Bits 下执行严格布局与 SVG 检查。
中间阶段显式配套固定的 Yosys 0.53 单元接口配置；最终阶段配套实际 Liberty。
生成的网表、JSON、综合脚本和日志均留在服务器的 ignored `dc_runs/`，不覆盖本目录。
完整命令和验收结果见[三阶段回归验收](../../../docs/reports/netlist_stage_regression.md)。

执行常规映射网表布局回归测试：

```bash
npm run test:mapped-cases
```

执行不带分组折叠的完整节点（Full-node）严格回归测试：

```bash
MAPPED_CASE_NO_COLLAPSE=1 npm run test:mapped-cases
```

在 Windows PowerShell 环境中，请先设置环境变量再运行测试：

```powershell
$env:MAPPED_CASE_NO_COLLAPSE = "1"
npm run test:mapped-cases
```
