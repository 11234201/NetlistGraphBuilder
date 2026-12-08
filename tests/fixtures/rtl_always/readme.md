# RTL always 夹具契约

这些输入固定受限 RTL 子集及拒绝边界。解析器仅保存语法；DFF、MUX、宽度与覆盖判断归派生层。原始模块不得被降级修改。

| 输入 | 预期 |
| --- | --- |
| 01_vector_dff | 一颗 8-bit 上升沿 DFF，D/Q 均完整连接 |
| 02_async_reset | 8-bit DFF，低有效 ARST，具名块及源码 span |
| 03_sync_reset | 4-bit DFF，高有效 SRST，复位值 0 |
| 04_enable | 下降沿 DFF 与 EN，无外部保持反馈 MUX |
| 05_nonzero_reset | 单颗 8-bit DFF，低有效 ARST=8'hA5，独立 EN |
| 06_comb_priority | 完整 if/else if/else 的优先级 MUX 与 ADD |
| 07_comb_case | 普通 case 的多匹配项、default 与选择比较/MUX |
| 08_incomplete_comb | always-inferred-latch，拒绝生成伪组合电路 |
| 09_mixed_structural | always 前后结构化实例均保留 |
| 10_unsupported_recovery | 拒绝循环/延时/initial/task/function/generate，后续实例与模块正常解析 |
| 11_disjoint_slices | 两个不重叠写区间保留真实位映射，无多驱动误报 |
| 12_failure_boundaries | 极性不匹配、混用赋值、阻塞读回依赖有明确诊断，交叉切片多驱动保留冲突 |
| 13_declarations_supplies | 参数化宽度和 signed 保留，supply 按宽度常量驱动，内联初始化仅告警 |
| 14_comb_defaults | 默认赋值后条件覆盖完整，不得误报 Latch |
| 15_explicit_hold | 显式 q<=q 与缺省 else 均可提取 EN |
| 16_unsupported_controls | 多时钟、通配 casez、wait 和语句内事件拒绝，后续模块安全恢复 |

所有 always 降级警告带 `operation=netlist.always.resolve`、`moduleName`、`span`、`severity=warning` 与 `partial=true`。解析预算和降级预算超限必须显式诊断并安全恢复；多个时钟、复位沿/条件矛盾、通配 case、语句内事件、循环和延时不能被解释为已验证硬件。

验收包括声明/块顺序排列、两个布局提供者、源模型不可变性、Single/Compare、Focused、Show Path、Inspector、SVG 及日志 JSONL。可运行断言随拥有行为的阶段添加，不以夹具存在代替实现验收。

常量复位条件各形式、深度/节点预算、转义标识符和排列组合由后续阶段的生成式小型单测补齐。切片可以生成独立寄存器节点或等价聚合，验收按连接区间事实，不强制节点数量。
