# 示例来源与用途

2026-12-01 本轮独立构造以下教学输入，未沿用此前未经确认的工程网表拓扑或实测时序。它们用于展示机制，不是 PPA 或性能基准。

| 输入 | 用途和来源 |
| --- | --- |
| `two_equivalent_style_modules.v` | 独立编写的 NAND / AND + INV 等价结构，含转义标识符；使用公开 Nangate 单元接口命名 |
| `compare_demo_timing.txt` | 上述结构的人工演示数值，用于正负 slack 和阈值展示，不是 STA 测量结果 |
| `hierarchical_escaped_compare.v` | 独立编写的 buffer / inverter 小图，展示名称内含 `/` 的转义标识符和 Compare 配对 |
| `hierarchical_escaped_timing.txt` | 配套人工时序数值，模块和实例均可精确匹配 |
| `multibit.v` | 独立编写的单 bit packed port、层次 MUX、寄存器连接示例 |
| `aig_mapped_names.blif` / `.level` | 独立编写的两输入 OR / NOR / XOR 真值表、源名称映射和人工层级数值 |

默认演示在 `src/app/sampleNetlist.js`、`src/app/sampleTiming.js` 中离线嵌入；`tests/unit/sample_examples.test.js` 校验它们分别与本目录网表、时序完全同步，网表测试副本也由同一校验保护。

`large_buffer_chain_1024.v`、`module_hierarchy_demo.v`、`aig_structure_demo.blif` 保留其人工机制示例用途。上述重建不修改 `tests/fixtures/mapped/` 中用户已确认由 GPT 生成的 47 个 case，也不修改其布局快照。EPFL 输入及来源、许可证和固定版本哈希仍位于 `tests/fixtures/aig/epfl/`，保持原样。

`tests/fixtures/concatenated_registers.v` 是本轮独立编写的配套测试输入：用四个标量寄存器、转义名、有序/旋转/嵌套拼接验证图、层次模板和 Inspector。其 `ALPHA_*` / `BETA_*` 类型是虚构名称，不代表具体工程库。
