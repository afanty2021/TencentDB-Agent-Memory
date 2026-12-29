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
- 场景命中闸 = **片段语义**（2026-12-09 所有者裁定 D-C 单独立项，取代双字计数）：查询按
  空白 + 标点（CJK 标点 + 全 ASCII 标点——切分集与 `_clean_scene_name` 的 `[\s\-./_]+` 对齐，
  「缺书-补搜」「缺书/补搜」与「缺书 补搜」同为两个片段，2026-12-29 评审 M-2 对齐）切片段
  （`_query_fragments`），共享双字须来自 **≥2 个不同片段**
  （`_SCENE_HINT_MIN_FRAGMENTS`），或单片段引用 ≥ **0.5** 场景名双字且场景名清洗后
  **≥8 字**（整题名连写例外，`_SCENE_TITLE_QUOTE_RATIO` / `_SCENE_TITLE_QUOTE_MIN_CHARS`）。
  演进：≥2 双字 → 12-08 D4 提到 ≥3（日常配对「缺书」+「补搜」不再过闸）→ 12-09 D-C 换计分
  维度——单个四字复合词（「师训平台」「每日简报」「缺书监控」）自身就是 3 双字，**计数阈值
  调到多少都杀不掉**（12-08 复审 N-11 三例 live 全 HIT），故改为「提及来自几个片段」计分；
  整题名连写例外为所有者同批裁定放行。**D-C 起两处分写的场景词重新过闸**（设计账 §4
  接受的残余——「缺书」+「补搜」分写即 2 片段，2026-12-29 评审 M-1 口径补句）；
  **同词跨两片段按两提及计**（「平台 平台怎么登」过闸——计的是含场景双字的片段数、
  不是相异双字，2026-12-29 评审 M-3 记录为 D-C 接受残余，收紧需新的所有者裁定）。
  **适用面 = 所有用户的所有回合**（人回合保持可命中——
  纯读侧注入 + 按人分库天然限幅）。设计账：`docs/plans/2026-12-09-scene-gate-fragment-semantics.md`。
- `_clean_scene_name` / `_scene_bigrams` 先剥 `.md` 后缀、再按 `[\s\-./_]+` 切分（M-7：旧实现把
  字母 m/d 折进分隔符类，`meds.md` 被搅成 `es`）。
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
- 场景闸钉（D4 → D-C 两批，`hermes-plugin/.../tests/test_cron_memory_policy.py`）：现行片段
  语义五钉——三复合词单片段 →None、双片段下界 →HIT、整题名连写 →HIT（例外）、部分题名
  4/12 →None（比率判别）、短名护栏（<8 字场景名不吃例外）；另 `.md` 后缀切分（M-7）、
  prefetch 接线钉（命中含 `<scene-block>` 且画像已压缩；「缺书监控」单片段之下不触发
  `scenario_read`；M-4——函数级钉对注入点变异全绿）、两预算的字面量区间断言（M-5）。
  变异账：D4 批 D4-M1…M7 **7 杀 0 幸存**；D-C 批 4 变异（回退旧计数/删例外/去护栏/比率
  0.5→0.3）**4 杀 0 幸存**，定义与跑账输出随 `docs/plans/2026-12-09-scene-gate-fragment-semantics.md`
  §5 归档，D4 清单与输出随 llm_wiki 仓 `docs/superpowers/reviews/2026-12-07-recent-changes-max/`
  归档可复跑。
- **变异清单归档惯例（2026-12-08 起）**：凡「N/N 变异全杀」的验收声明，变异定义与跑账输出
  随提交或评审目录归档、可复跑（2026-12-07 评审 M-26：只报数字不出清单的账无法复核）。

## 网关生命周期（2026-12-28 合同重写后的三态，12-29 评审 I-2/M-4 补）

网关（:8420 的 node/tsx sidecar）有三种属主姿态，**排障前先判当前是哪种**：

1. **脚本托管（现 live 姿态，12-28 21:33 起）**：`respawn_auth.py` 起的网关带全三钥
   （stdout 横幅 `auth=ENABLED`）。重启走 respawn 配方（`~/kb-dumps/tdai-auth-restore-20261206/respawn_auth.py`，
   干跑 `plan` / 实跑 `restart`，SIGTERM 只发监听进程、绝不 SIGKILL）。
2. **插件托管**：launchd 不托管 MemoryCore 网关——**机器重启后的默认姿态**就是插件
   supervisor 按需拉起（首个记忆回合触发，~2s ready）。此姿态下网关随 Hermes 主网关
   进程跨代存活（soft_release 不杀、atexit 杀手兜底、守护进程 os._exit 边界网关存活），
   `ensure_running` 对「我们自己 spawn 但健康探活失败」的挂死子进程做一次有界 SIGTERM
   回收再重拉（2026-12-29 评审 M-5）。
3. **显式 shutdown**：`GatewaySupervisor.shutdown()` 语义上是运维全断路径——但 8b7e617
   之后插件包内外**零调用方**（Hermes 逐出走 `provider.shutdown()` → 内部改调
   `soft_release()`），实际的全断就是姿态 1 的 respawn SIGTERM。

**任何网关侧改动（env / 钥 / 代码）都要显式重启网关**：软释放合同下不再有「逐出即
重拉」的事实自动部署——tsx 直跑检出源码，**改 MemoryCore 源码后只 kickstart Hermes
吃不到新代码**，必须按姿态 1 的配方重启网关（2026-12-29 评审 M-4 补「code」）。重启前
先提交检出（未提交的源码改动对尚未加载的模块即生效）；避开周日 19:00–20:00。
