# AnchorLayered 百万门第三轮实测与检视记录

[执行路线](../plans/anchor_layered_1m_round3_execution_2026_12.md) · [F1 对照](anchor_layered_1m_p2_execution_2026_12.md#f1-最终集成验收)

## M0　基线与诊断时间线

远端根目录为 `mfs-remote:/home/wzh/my_code/netlistGraphBuilder/layout_r3_da3b383e_F3o3hNqF/`。路径均相对此目录。只读复用 F1 和首轮输入，未传入当前工作区的并行产品修改。Node 24.16.0，V8 13.6.233.17-node.49，Yosys 0.53，Linux 6.2.0-32-generic，映射上限 65,530。启动时可用 234 GiB。

- `base/` 从 F1 快照独立复制。将 `src/` 与顶层 `tools/*.mjs` 的 Git blob ID 和相对路径按路径排序，每行以单空格分隔、LF 结尾，非 JS/MJS 文本先统一 LF。708 项总 SHA-256 为 `998627152785ed2e905db7bebbbd830e22645a9667e2a065f89d540640b323a5`，与 `db29d7de`、`da3b383e` 一致。
- 在 `base/` 执行 F1 的 `python3 dc_runs/suite.py verify` 和 `python3 dc_runs/check_suite.py base`。首轮两份输入各 11/11，固定 483 定义和两模式 1,484 项输出的摘要与[旧基线](../plans/anchor_layered_1m_p2_execution_2026_12.md#已核对的基线摘要)一致。百万门和 47 图回归 manifest 的摘要分别以 `e319d4b9`、`0b800592` 开头。证据见 `base/dc_runs/{host,verify,coverage}.log`。

### 两轮检视与修复

1. 在 [P5 探针](../../tools/anchor_1m_routing.mjs)中拆开前验内部、端点、边界构造与第一条边界返回。只在调用所属计时器有效时采集，构造边界按 2 的幂及末项报告，`step=boundary` 才表示该边界已布线。校验未过、取消、回调失败和冻结失败保留已完成前缀，不发布完整阶段。第一轮专项 40/40。首次全套测试暴露刚启动的子进程 RSS 读数可能为零，修正为允许初始零值且要求后续正采样。
2. [专项入口](../../tools/profile_anchor_1m.mjs)的 `--timeline` 与 `--plain` 互斥。时间线关联父进程最后收到的阶段，不推测未返回的进度。分开记录子进程采样、编码与管道写入、父进程 procfs 读取及同步追加文件的耗时。后两种读取的时间区间不能当成同一瞬时值。持续写盘失败保留首个异常。修复注入测试的 CLI 参数传递，并核对跨模块重置、旧进度隔离、错误堆栈和 cause。

在 256 个独立三点分量上，开启时间线后，逐次采集造成 7,866 条阶段事件、父进程追加约 211 ms。只汇总第 3 个起的小分量进出事件后，阶段事件降至 255 条，追加约 14 ms。独立复算 7,620 条被汇总事件的顺序摘要一致。无探针、逐次时间线和汇总时间线的最终指纹一致。这里仅报告诊断开销。常规带探针模式仍保留逐项记录。见 `m0_review/dc_runs/small-*.jsonl` 和 `compare.log`。

`m0_review/` 执行 `node --test tests/unit/anchor_1m_*.test.js` 42/42，`npm test` 4,044 通过、1 跳过，`npm run test:architecture` 检查 617 模块、1,771 依赖，`npm run test:docs` 通过。见 `dc_runs/round2d.log`、`final.log`。仅离线诊断、测试和文档改变。

### BHT 进度

在 `m0/` 对 `extbht.json` 的 `bp_fe_bht_bht_idx_width_p9` 逐阶段单独运行 `--timeline --timeoutMs 620000`。该快照已包含最终 P5 计时点，尚未加父进程开销合计和小分量汇总。mapped、coarse 进程各用 40.55、111.01 s，输出与 F1 的两种模式逐项一致。见 `m0/dc_runs/*.bht.jsonl`。诊断与常规验证存在并发，不用这些时间计算提速。

proc 的 P3 用 173.204 s，合并、端口与自环分别用 49.601、16.072、25.024 s，P4 用 201.996 s。进程在 551.833 s 进入 P5，590.203 s 完成前验，606.679 s 完成端点索引，619.934 s 完成分组。超时前最后一次报告已构造 8/543 条边界，没有收到第一条布线完成记录。监督器在 620.954 s 记录超时与 SIGKILL，峰值 14,597.02 MiB。见 `m0_review/dc_runs/bht_complete.log`。这次分组结束时只余约 66 ms，无法据此估算首条边界布线成本。L7 优先复查前验、端点和分组。
