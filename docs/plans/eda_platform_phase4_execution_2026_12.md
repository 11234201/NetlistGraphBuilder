# EDA 平台 Phase 4–5 执行记录

## 范围和节奏

依据用户提供的三份 `eda_platform_*_2026_12.md` 计划，从已完成的 Phase 0–3 继续。
分支为 `codex/eda-platform-phase4-5`。按工作包独立提交，每个工作包两轮代码检视、修复和复验；
Phase 4 全部 AC 满足前不签收整个阶段，私有 Adapter 由内部仓库独立签收。

## WP-13：Selection Event Stream

实现 Node/Python/C++ 鉴权 SSE、128 条重放、订阅通知、canonical ViewSession 80ms 去抖与串行发布，
及 Tcl 8.5 非阻塞 `OnSelection` / `OffSelection`。Windows 封装复用 Python，实现模块加入离线复制清单。
使用说明见[远程工作台指南](../guide/08-remote-workbench-and-eda.md#选区事件回调)。

两轮检视与修复：

1. 修复 wire envelope 的宿主赋值字段冲突、同文档切模块后的迟到选区、慢请求乱序、跨文档日志去重；
   补 canonical 位段、Compare B、关闭/取消和成功恢复测试。
2. 修复订阅发生在两次 poll 间隙时的通知丢失，Python 原子订阅状态快照、Tcl 回调异常隔离及日志脱敏；
   AIG 显式读取活动 session/unit 身份。重新生成 Native 内嵌资源后复验三宿主。

验证位置：`/home/wzh/my_code/netlistGraphBuilder/eda_platform_phase4_20261211`。
原始日志保存在其 `dc_runs/phase4_live_provider/`，不提交生成物。

| 检查 | 结果与证据 |
| --- | --- |
| 全单测首轮 `npm run test:brief` | 3164 通过、1 跳过、0 失败；`wp13_unit_round1.log` |
| 三宿主真实 HTTP | 3/3；`selection_host_final.log`，含认证/订阅间隙/128 重放/释放/日志 |
| 三宿主真实 Chrome | Node 141ms / Python 138ms / C++ 136ms 点击至事件，均小于 200ms；`wp13_browser_final.log` |
| 浏览器功能与诊断 | canonical 多 bit 区间、Compare B、无 hover 事件、重放通过；实际 Log 详情及 JSONL 保留原异常且无令牌/网表原文 |
| 远程协议 | 60/60；`remote_protocol.log` |
| 原生聚焦 CTest | 4/4；`native_*` |
| Tcl E2E | 4/4，含真实 StartGui→Native→Tcl、回调失败隔离与释放；`native_*` |
| 全单测最终 | 3170 通过、1 跳过、0 失败；`wp13_14_unit_final.log`（含 WP-14 契约 27 项） |
| 架构/文档 | 516 模块、1388 边，未解析/越层/环均 0；文档 1423 链接、missing=0 |
| Windows 离线包 | `release:windows -- -SkipTests -PackageSuffix eda-phase4` 通过构建/资源哈希/启动冒烟；ELK 许可保留 |

限定：`OnSelection` 要求 `StartGui` 管理的会话；只有 `Connect` 的 state 无凭证，明确返回错误。
无订阅者时不采集选区，重放只涵盖已发布事件；`revision` 主题预留供后续 Provider 接入。

Windows 发布门禁遇到两项已有平台测试问题：绝对路径被当 ESM URL，以及只读文件句柄调用 utimes 返回 EPERM。
分别改为 `reporterUrl.href` 和路径版 utimes，保持原断言；本机聚焦 4/4、6/6 通过。
修复独立提交为 `67b0c9a8`。远端完整套件通过后，Windows 打包跳过重复单测，资源校验与内置冒烟均通过。
专用 ZIP SHA-256 为 `4a797fed4a0425a056e5a6b9618f629d3ca688854ea52ee2c6f1843b2818bd10`。

## WP-14：Live Data Provider Contract v1

新增[公共契约规范](../design/live_data_provider_contract_v1.md)、纯 JS 校验器和 27 项聚焦测试。
七个核心只读方法及可选事件均有完整 JSON Schema；安全冻结副本保留 canonical/display/escaped、
多 bit 切片拼接、参数绑定和时序版本，非法 DTO 抛出精确字段路径的 `ProviderDtoError`。

两轮检视与修复：第一轮消除端口校验 O(n²)、属性顺序依赖和完整 RPC 的重复复制；
第二轮收紧 cone/path 判别联合、稀疏数组错误路径、层次参数唯一性、trace 上限和时间校验。
独立复核了 parser/IR、只读契约与日志职责边界：纯契约不吞错、不记录数据，后续操作边界保存原异常。
27/27 聚焦、最终完整单测 3170 通过/1 跳过、架构及文档门禁通过，证据同上表。

## 后续状态

WP-15 客户端/IR/安全代理开发中；WP-13 提交为 `ad2b0c94`。
WP-16、WP-16b、WP-17、WP-18 保持待实施。不得将已完成的前置基础设施视为整阶段交付。
