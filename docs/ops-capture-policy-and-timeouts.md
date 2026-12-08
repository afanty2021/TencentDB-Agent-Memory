# 运维文档：记忆捕获策略、预取塑形与 LLM 超时预算

> 2026-12-08 补（12-07 评审 M-25/M-26 + D5 + D4 落地）。cron 记忆行为与超时预算的旋钮面
> 集中在 `sync_turn(memory_write=)`、预取塑形常数和 `llm.timeoutMs` 三处。

## sync_turn 的捕获策略（`memory_write` kwarg）

- **必须保持显式 KEYWORD_ONLY 参数**：Hermes 只在 provider 签名声明该参时才转发
  （ABI 签名门）——改名/收掉参数 = 静默回到全量捕获。
- `{"mode": "none"}`：整回合不捕获（L0 都不写）；`{"mode": "output_only", "label": "…"}`：
  user 侧换成 label 只留产出；**缺省 / 未知 mode / 坏 shape = fail-open 全量捕获**（历史行为）。
  这个 fail-open 是有意的：策略丢了只多记、不丢档；排障时先查「捕获怎么变多了」= 策略没送达。
- 送达链：Hermes scheduler → agent 暂存 → `sync_all` 签名门 → `sync_turn`。中断链路任意一环
  的症状都是「全量捕获回潮」， Hermes 侧的丢弃告警（scheduler WARN `DROPPED`）是第一观测点。

## 预取塑形（prefetch）

- `compress_persona`：注入视图把画像截到 **6000 字**（`_PERSONA_MAX_CHARS`），截法=丢尾部主题章
  （怎么说话/怎么判断），库内全文不动；「Scene Navigation」索引段整段剥掉、命中场景时以
  `<scene-block>` 正文重注入（预算 **4500 字**）。
- 场景命中闸 = 查询与场景名的连续双字 ≥ **3**（`_scene_bigrams`）。2026-12-08 所有者裁定 D4 选 B：
  闸从 2 提到 3——「师训」「平台」「简报」是本站日常词汇，2 双字的日常配对（「缺书」+「补搜」、
  「平台」+「简报」）会把运营场景块注进随手的人类回合；cron 任务的 `memory_query` 按 ≥3 校准
  （「缺书自动补搜」的查询已随裁定补词过闸，其余 live 任务复核仍命中/本就不命中）。**适用面 =
  所有用户的所有回合**（D4 同时裁定：人回合保持可命中——纯读侧注入 + 按人分库天然限幅）。
- `_scene_bigrams` 先剥 `.md` 后缀、再按 `[\s\-./_]+` 切分（M-7：旧实现把字母 m/d 折进分隔符类，
  `meds.md` 被搅成 `es`）。
- 命中时多一次 `scenario_read`；失败被吞后仍记成功——排障看 `scenario_read` 的实参而非返回。

## LLM 超时预算（`llm.timeoutMs`）

- **12-08 起 L1 与 L2/L3 同预算**：`createL1Runner` 把 `cfg.llm.timeoutMs` 传进
  `extractL1Memories`（抽取调用）与 `batchDedup`（冲突判定调用）——此前 L1 写死 180_000
  与配置脱节（12-08 复审 N-3 订正：12-03→12-08 日志窗内 L1 抽取 47 次、零超时，未观测到
  掐断，是按所有者 D5 裁定对齐、不是修现实故障；L1 的 LLM 失败是扣住游标下次重抽、不丢
  L0——「整轮白跑」是 L3 的故障形态，不是 L1 的）。
- 直构 `extractL1Memories` / `batchDedup` 不传 `llmTimeoutMs` 时保持 180_000 缺省
  （OpenClaw 路径与脚本行为不变）；`PersonaGenerator` 同样 180_000 缺省、装配点继承配置。
- live（gateway）：`llm.timeoutMs=600000`；仓内 `tdai-gateway.standalone.yaml` 显式 120000——
  部署改超时预算改的是配置，不是代码。
- **例外（12-08 复审 Info 12）**：`src/core/scene/scene-condense.ts` 的
  `SCENE_CONDENSE_TIMEOUT_MS = 180_000` 是独立的单次预算（11-29 设计），**不随**
  `llm.timeoutMs` 变；「管 L1+L2+L3」的口径不含它。
- **单次调用的最坏墙钟（Info 12）**：每次尝试各拿一份 `timeoutMs` 预算、回落端点另起一份
  （`adapters/standalone/llm-runner.ts`）——live 600000 下最坏约 1200 秒（此前 180+180≈360
  秒）；一轮 L1 有抽取与判定两次调用。只在模型挂住时体现（捕获走后台 worker），不是常态延迟。

## 测试与变异账

- 超时链钉：`src/core/record/__tests__/l1-timeout.test.ts`（抽取/去重/两跳）+
  `src/utils/__tests__/pipeline-factory-l1-timeout.test.ts`（装配点）；
  `persona-generator-timeout.test.ts`（L3）。
- 场景闸钉（D4 落地批）：`hermes-plugin/.../tests/test_cron_memory_policy.py` —— 阈值 3 的
  两侧边界（「缺书监控」恰好 3 命中 / 日常配对 2 双字不命中）、`.md` 后缀切分（M-7）、
  prefetch 接线钉（命中含 `<scene-block>` 且画像已压缩；下限之下不触发 `scenario_read`；
  M-4——函数级钉对注入点变异全绿）、两预算的字面量区间断言（M-5）。变异账 D4-M1…M7
  **7 杀 0 幸存**，清单与输出随 12-07 评审目录归档可复跑。
- **变异清单归档惯例（2026-12-08 起）**：凡「N/N 变异全杀」的验收声明，变异定义与跑账输出
  随提交或评审目录归档、可复跑（2026-12-07 评审 M-26：只报数字不出清单的账无法复核）。
