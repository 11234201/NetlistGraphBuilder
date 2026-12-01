# Show Path 宽报告可读性修正

日期：2026-12-01。用户反馈上一版将信息挤在左下角并产生多个滚动区，不能作为可读性验收通过。用户明确选择独立宽面板，并要求定位成功后关闭面板回到画布。

## 调整方案

1. 将 Path information 从 Navigator 移到 body 级原生 dialog。应用查询后默认打开宽报告；已有报告的 Show Path / Open Path 入口直接打开报告。查询编辑留在已有 Navigator，通过 Edit query 返回，避免改变 Netlist/AIG 的导航归属。
2. 表格行高从 72px 改为 36px，名称、最短、最长及状态同行。摘要、分类、筛选、排序和选中项操作固定显示；解释与诊断内容放入同一个主列表滚动区，不再为摘要和详情创建滚动区。
3. Close / Escape 保留查询、排序、筛选与选中项。鼠标 Locate 与键盘 Enter 使用同一当前性校验，定位成功后关闭；失败保留面板并在面板内提示，同时记录原异常和工作区归属。
4. 检视并复验实际浏览器效果：1366×768 与 1920×1080 默认宽报告至少显示 10 个完整结果行，报告内只有一个纵向滚动区，关键操作可见，无水平溢出。验证关闭/重开、Edit query、Netlist/Compare/AIG 定位、日志详情与 JSONL。此前“至少显示一行”的标准作废。

## 实施边界

- 复用已有排序/筛选模型和虚拟列表，不修改路径计算、布局/Simple、SVG 报告或分析预算。
- 原生 dialog 与原报告共用一个控制器；远程分页继续有界。虚拟窗口扣除解释区/表头的内容偏移，滚动不重复排序。
- dialog 打开、定位及渲染异常沿 Show Path 边界记录 `details.error`；取消和过期操作不产生错误。异步定位只能关闭发起它的同一报告窗口。
- 运行聚焦测试、`npm test`、架构/文档检查、Show Path 浏览器回归及 Windows 离线打包。远程 SSH 在本会话两次握手超时，使用已验证的本机工具，日志和截图放在忽略目录 `dc_runs/show_path_wide_report_2026_12/`。

## 执行记录

- 已完成 body 级宽报告、36px 密集行与单列表滚动；默认应用后打开，关闭和重开保留浏览状态，Edit query 返回原端点编辑区。1366×768 与 1920×1080 实测报告宽 1120px，默认至少 10 个完整结果行，关键操作可见，无水平溢出。截图已人工核对。
- 鼠标、Enter 和远程 `path locate` 共用等待定位成功后关闭的流程；失败保留报告并记录原异常。检视后修复 Compare 只移动视口但未选中目标的问题，改用现有 Compare 选择入口；修复搜索框吞掉 Escape 的行为，使 Escape 关闭且保留筛选。
- 聚焦测试 57/57 通过；随后补充说明展开时的虚拟窗口偏移与键盘定位回归，报告视图测试 11/11 通过。完整 `npm test`：2181 项，2169 通过、12 跳过、0 失败。架构检查：435 模块、0 未解析依赖、0 越界、0 环。文档链接检查通过。
- `npm run test:show-path-browser` 通过：Netlist/AIG/Compare、64 项连续报告、单滚动区、排序/筛选/复制、关闭/重开、Edit query、鼠标/Enter 定位、Compare B 侧选择隔离、错误保留及 Log 详情/JSONL。异步定位延迟、关闭重开代次和原错误归属有单元回归。
- `npm run benchmark` 使用 `native-layered`，1024/4096/8192 cells 全部 routed、0 violations。`npm run release:windows -- -SkipTests -PackageSuffix wide-path-check` 通过；ELK 许可随包保留。测试、截图和日志留在 `dc_runs/show_path_wide_report_2026_12/`，验收包位于忽略的 `dist/`，不提交产物。
