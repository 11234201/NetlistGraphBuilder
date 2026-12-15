# 工作台长列表阶段记录

[范围与验收矩阵](../plans/workbench_continuous_lists_2026_12.md) · 2026-12-15

## L0 · 基线

- 当前产品版本为 4be62805。测试在 mfs-remote 的 `/home/wzh/my_code/netlistGraphBuilder/continuous_lists_20261215_sU5dKkZ6` 下进行。用服务器已有的同版本基线复制出 baseline、main 和分项验证目录，隔离本机并行的非本任务修改。Linux x86_64，Node 24.16.0，Chrome 146.0.7680.164。各副本先执行 `. ../env.sh`。
- 运行 [continuous_list_trace.mjs](../../tests/e2e/continuous_list_trace.mjs) 生成 206 个引脚，P100 使用重复位。1366×768，SVG，默认顺序 P0 至 P204 再到 Y。初选 100 行。ui controls 的 pin-signals 初值 1/3。ui page 往返 1、2、3，均返回指定的一基页码。第 2 页从 P100 开始，P99 在上一页。输出有序名称、文本及每行的实际 target ID。脚本同时在 1600×900 记录 shared_cone.dot 与含映射、CI 的 ci_metadata.blif。
- 原始证据在 baseline/dc_runs/list_trace/ 下的 netlist.png、dot.png、blif.png、metrics.json 和 pins.json，后者 SHA256 为 `c459bf486edf9264039916b7e278c3e7a3582f62024d8d67983c4bebc42e522f`。首次选中含自动化等待 237 ms，两个预热动作后五轮往返的中位数为 116.0 ms，最大 142.7 ms。包含命令调用与两个动画帧，不能当作单帧耗时。
- 检视时发现仅按名称收集结果会掩盖顺序错误，补充逐窗口连续性检查。保留旧版 12/13 条分析结果、205 条注释、207 个 CI 字段与 201 条块用途用例作为功能对照。
- trace.log、trace2.log、netlist_analysis_display.log、inspector_attribute_paging.log、aig_ci_input.log、aig_structure.log 对应的浏览器用例均退出 0。两次行记录哈希一致。补齐远端副本遗漏的 .gitattributes、.editorconfig、.gitignore 后，文档链接检查缺失 0 项。原始时序为首轮，第二轮在 trace2.log。
