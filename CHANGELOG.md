# Changelog

本文件记录 **TencentDB Agent Memory** 的显著变更，格式遵循
[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循
[Semantic Versioning](https://semver.org/)。

覆盖仓库全部开源模块：`MemoryCore` / `MemoryPanel` / `MemoryKnowledge` /
`MemoryProxy` / SDK。

---

## [未发布]

### ♻️ 网关生命周期合同重写（2026-12-28，8b7e617）与挂死回收（2026-12-29 评审批）

`provider.shutdown()`（= Hermes agent 缓存逐出路径，每条企微 `/new` 类消息触发一次）
此前对 supervisor spawn 的网关整进程组 SIGTERM：每次会话重置付出 ~2s 重拉、且掐死在途
L1/L2/L3 管线任务（12-28 live 实证 reset 恰逢 L2 chunk 运行中 → Task ownership lost）。
8b7e617 重写合同：`soft_release()` 只释放实例不杀子进程；spawn 的子进程登记模块级
owned-registry，`atexit` 杀手在解释器正常退出时统一 SIGTERM→SIGKILL 收割（显式
`shutdown()` 保留为运维全断路径并从注册表摘除已杀项）；已知边界 = fork 守护进程优雅
退出终点 `os._exit` 绕过 atexit，网关届时存活由下一进程 `ensure_running()` 复用。
**后果（运维可见）**：① 逐出不再回收 hung 网关——新补的 `ensure_running()` 有界
SIGTERM 回收只覆盖「我们自己 spawn 但健康探活失败」的子进程（2026-12-29 评审 M-5）；
② 插件拉起的网关跨守护进程重启存活，**网关侧 env / 钥 / 代码轮换都必须显式重启网关**
（tsx 直跑检出源码，只 kickstart Hermes 吃不到新代码）；③ `GatewaySupervisor.shutdown()`
在插件包内外零调用方，实际的全断是 respawn 脚本的 SIGTERM。三态（脚本托管 / 插件托管 /
显式 shutdown）的排障口径见 `docs/ops-capture-policy-and-timeouts.md`「网关生命周期」。
钉：五枚合同钉 + 新增跨进程 atexit 钉（driver 子进程干净退出、父进程断言子进程已死——
注册行被删时五枚直调钉全绿而本钉必红，12-29 评审 I-1）+ 挂死回收钉（SIGSTOP 假网关 →
回收换新 pid）。

### 📉 ensureChatMemoryAsset 失败日志降噪（2026-12-28，da90023）

`conversation/add` 每次都重试 `ensureChatMemoryAsset`（失败降级策略、不阻塞 L0 写入），
对持续缺失的 (team, agent) 每笔写一行 WARN 刷屏（live team=default agent=default 自
10-25 起每笔 L0 一行）。降噪：同 (team, agent) 首次失败 WARN、之后同键降 DEBUG；
ensure 成功即清除已告警标记（成功后再失败 = 新一轮仍 WARN 一次）；容量帽 4096，
淘汰为 **FIFO**（Map 插入序、命中不重插——2026-12-29 评审 M-7 订正旧注「LRU 式」，
与 metadata-service 的 `ensuredChatMemoryAssets` 同为插入序淘汰）+ 帽满淘汰行为钉。
重试语义不变。验证：12-28 22:31 自然流量实证（首败 22:15:01 WARN 恰一笔、同键再败
降 DEBUG）。

### 🚪 场景闸换语义：不相邻片段 + 整题名例外（2026-12-08/09）

预取（prefetch）的场景命中闸决定把哪个场景块以 `<scene-block>` 注入回合。
旧形态是「查询 ∩ 场景名的清洗双字 ≥ N」的集合计数，两笔所有者裁定先后重塑：

- **D4（12-08，选 B）**：阈值 2 → **3**。日常词配对（「缺书」+「补搜」、
  「平台」+「简报」）会把运营场景块注进随手的人类回合；cron `memory_query`
  已随裁定校准。残余当场留账：单个四字复合词自身就是 3 双字，计数维度杀不掉。
- **D-C（12-09，单独立项）**：**换计分维度**——查询按空白/CJK 标点切片段
  （`_query_fragments`），命中的双字须来自 **≥2 个不同片段**；另设**整题名连写例外**
  （单片段引用 ≥0.5 场景名双字、名 ≥8 字）。「师训平台是什么」「每日简报怎么写」
  「缺书监控」三类复合词从 live HIT 变 None；两个 live cron 查询原词照常命中，
  jobs.json 不动。变异账 4 杀 0 幸存、离线新旧语义矩阵（主库 11 场景 + lt-tutor
  六用户库零回归）随
  `docs/plans/2026-12-09-scene-gate-fragment-semantics.md` 归档。

实现集中在 `hermes-plugin/memory/memory_tencentdb/__init__.py`（常量区 +
`_clean_scene_name` / `_query_fragments` / `_scene_match_score` /
`pick_scene_for_query`）；prefetch 接线、4500 截断、异常吞噬与
`memory_tencentdb_read_scene`（不过闸）均不变。
**2026-12-29 评审批补**：切分集与 `_clean_scene_name` 对齐（补全 ASCII 标点——
「缺书-补搜」「缺书/补搜」与空格形同为两片段，评审 M-2）；两条**接受残余**成文：
D-C 起两处分写的场景词重新过闸（评审 M-1 口径补句）、同词跨两片段按两提及计
（评审 M-3——计的是含场景双字的片段数、不是相异双字，收紧需新的所有者裁定），
均记入 ops 页与设计账 §4。

### 📉 可观测性降噪（2026-12-03）

宿主插件对 `/health` 的周期探针与 TCP 短连接日志长期占据无轮转的
`gateway.stdout.log`（实测 38.56 天 191MB：探针 START/END 各 66 万行、字节占约
一半（近期切片 90%+），`tcp.connect` 66 万行 / 74MB），真实运行信号被淹没：

- `ConsoleTraceMiddleware` 静音**成功的** `GET /health` 探针（`84ef117`）：
  成功（<400）不再记 REQUEST_START / REQUEST_END；失败（≥400 或抛错）照记，
  探针失联时日志里仍看得见。`handleHealth` 恒 200（degraded 写在 body 里），
  degraded 态同样静音——盯 degraded 应在 handleHealth 层打点
- TCP 建连诊断 `[skill-perf] tcp.connect` 抽成 `attachTcpConnectLogger` 并默认
  关闭（`85fec88`）：排查反代/网关连接复用时显式设 `TDAI_DEBUG_TCP_CONNECT=1`
  启用；`start()` 时一次性读取，改后需重启网关生效

两项 2026-12-03 起在线上生效，实测残余日志量约为修复前的 14%，其余为真实
诊断信号（pipeline / worker tick 的 DEBUG/INFO）。

---

## [2.0.2-beta.1] — 2026-09-07

### 🗄️ MongoDB 存储后端（试验特性，可选，默认关闭）

默认存储仍为 sqlite，现有部署无需变更。MongoDB 作为可选后端提供，
可用于需要 mongot 原生全文检索、或评估非 sqlite 数据面的场景：

- 新增一键入口 `./start-all-mongo.sh`；未配置 `MONGODB_ENDPOINT` 时，
  脚本在本机拉起 `mongodb-atlas-local` 容器（非云上 Atlas）
- 启用后将 `MEMORY_CORE_STORE_MODE=mongodb` 写入 `.env`，后续启动
  保持该后端，不会静默回退到 sqlite
- **切换存储后端不会迁移已有数据。** sqlite 与 MongoDB 使用相互独立的
  数据目录 / 实例，切换后原数据仍留在原后端。当前版本需自行备份并
  手工迁移；后续版本将提供官方迁移工具

用法见 [INSTALL_CN.md](./INSTALL_CN.md)「MongoDB 存储后端（试验特性）」章节。

### 🧰 技能（Skill）体验优化

- 技能检索与展示更结构化，信息更清晰、调用更稳定
- 历史遗留的异常技能数据自动修复，旧资产无缝兼容

### 🔄 会话与接入体验

- 更多客户端接入更顺畅，文字模式客户端也能开箱即用
- 团队 / Agent 选择列表完整展示，团队较多时不再漏选
- 会话重置完成提示更清晰

### 🔐 兼容 OAuth2 · 对接企业内部 OA 登录

- Panel 登录侧兼容标准 OAuth2 协议，可对接企业内部 OA / SSO 系统
- 各家 OA 协议细节不同，仓库里提供了对接骨架和配置项，
  用户按自家 OA 的 `authorize` / `token` / `userinfo` 端点做少量适配即可
- 完成对接后，团队成员可直接用 OA 账号登录 Panel，用户身份与 `user_key`
  自动打通，不再需要单独下发/记忆一串 `sk-mem-...`

### 📊 数据分析与可观测性（可选，默认关闭）

- 全新数据分析页，团队使用情况一目了然，辅助你判断记忆资产的沉淀效果
- 关键环节补充埋点与可观测数据，运维排查更直观
- **默认关闭**；开启需要三个服务分别配置 ClickHouse：Proxy / Knowledge
  负责埋点上报（Proxy 记录 memory / skill 工具调用，Knowledge 记录
  wiki / code-graph 工具调用），Core 负责查询接口。Panel 会调用
  Core 与 Knowledge 的配置发现接口判断是否启用，启用后再调查询接口
  拉取数据。详见 [INSTALL_CN.md](./INSTALL_CN.md) 的
  「数据分析与可观测性（可选）」章节

### 🐛 修复

- 修复部分场景下记忆召回为空、检索降级不生效的问题
- 修复个别情况下记忆解析失败、历史消息重复的问题
- 修复多团队切换时列表被截断、显示不全的问题
- 修复部署脚本在部分环境下的兼容性问题

---

## [2.0.1] — 2026-08-25

### 🚀 支持更多 Agent 客户端

现在无论你用哪款 coding agent，都能直接挂上团队记忆：

- 新增 **OpenCode** 客户端接入
- 新增 **DeepSeek Harness (dsh)** 接入 —— DeepSeek 官方 agent harness 的
  Web UI 会话可直接接入 Proxy，自动获得团队记忆 / skill / 知识注入
- 新增 **Codex CLI** 接入
- 新增 **WorkBuddy** 客户端接入，开箱即用
- 多款客户端的首次引导与重置体验保持一致，切换更顺畅

### 🤖 会话内直接下指令

不用切到面板，在对话里就能完成常用操作：

- 会话中途一键重置绑定（换团队 / 换 Agent / 换任务）
- 对话内直接创建 / 更新任务
- 指令响应更快，减少等待

### 🧠 冷启动开箱即用

- 创建团队或用户即自动生成默认 Agent，无需手工配置
- 管理员可自定义默认 Agent 模板，新用户冷启动自动套用
- 支持从 IDE 里已有的 Agent 一键导入资产，快速起步
- 接入后默认绑定任务，即开即用

### 🔄 会话绑定更稳定

- 会话绑定持久化保存，重启不丢失
- 切换 Agent 后记忆与技能正确跟随切换，不再串场
- 修复部分客户端历史回放被误判的问题

### 🧰 技能（Skill）体验升级

- 会话里新建的技能立即可被检索到，不再有"搜索盲区"
- 恢复技能 ID 的展示与一键复制
- 技能支持在线编辑
- 新增接入向导技能：跟着引导一步步配置，或一条命令自动完成 Proxy 接入

### 🎛️ Memory Hub 面板

- 全新登录页，加入点阵波纹动效
- 团队编辑 / 删除入口整合到团队切换器，操作更顺手、修复切换异常
- 管理员创建账号时可自定义 User_Key
- 新增对话记忆搜索：跨会话的语义与关键字检索，按权限精确控制可见范围；
  支持对单层记忆直接覆盖修改
- 资产 ID 直接展示并可复制；列表完整加载，修复分页截断显示不全的问题

### ⚙️ 一键部署增强

- 启动脚本支持交互式配置，自动预检 LLM 通路与端口占用，避免部署踩坑
- 客户端接入地址一键复制，单机部署下自动解析为宿主机地址，外部客户端可直接连接

### ⚡ 性能优化

- 知识库列表加载提速，常用路径更快响应
- Wiki 页面并发构建，单页失败自动重试，大批量文档导入时间大幅缩短

### 📚 文档

- 按客户端拆分独立接入文档，各 agent 各有一份清晰的接入指南
- 新增面板与 API 使用文档
- 补充英文面板截图与 README 更新

### 🐛 修复

- 修复多 Agent 场景下记忆检索为空的问题
- 修复资产解绑不生效、资产较多时记忆 tab 丢失的问题
- 修复导入历史会话时间错乱，恢复原始时间线
- 修复编辑场景时部分内容被重复展开的问题
- 修复 macOS 下部署脚本的兼容性问题
- 修复依赖缺失导致的安装报错
- 修复部分客户端首次引导表单在老版本上的兼容性问题
- 新增清空对话记忆功能，支持批量删除

---

## [2.0.1-beta.1] — 2026-08-13

### 🧠 冷启动开箱即用 · 默认 Agent + 预置 Skill

- 创建团队/用户即自动生成默认 Agent，无需手工配置
- 客户端接入地址一键复制，支持指向 Memory Proxy
- 单机部署下接入地址自动解析为宿主机地址，外部客户端可直接连接

### ⚡ Wiki 生成加速

- 优化 Wiki 生成，页面并发构建，大幅缩短大批量文档导入时间
- 单页失败自动重试，不再拖停整个批次
- 生成进度与单页状态实时可见

### 🧰 Skill 生态

- 新增 Skill 导出功能
- 优化 Skill 检索，私有 Skill 可被检索到，结果更精准
- 优化 Skill 提取能力，捕获范围更广

### 🔀 Memory Proxy · 新增客户端接入

- 新增 Codex CLI 接入
- 新增 WorkBuddy 客户端接入
- 新增 DeepSeek Harness (dsh) 接入 —— DeepSeek 官方 agent harness 的 Web UI 会话
  可直接接入 Proxy,拿到团队记忆 / skill / knowledge 注入;支持 aux 请求短路
  (compaction / title-gen) 与 CLI headless bypass
- 优化 code-graph 资源与工作区的关联

### 🎛️ Memory Hub 面板

- 重构首次使用引导流程，新增 Agent 绑定步骤
- 优化面板交互、加载骨架屏与过渡动效
- 优化 Task 页用户展示名解析
- 优化资产页面布局与归属/共享规则说明
- 修复资产较多时记忆 tab 丢失的问题

### 🐛 修复

- 修复多 Agent 场景下记忆检索为空的问题
- 修复资产解绑不生效的问题
- 导入的历史会话保留原始时间，时间线不再错乱
- 修复某些场景下记忆丢失的问题
- 新增清空对话记忆功能，支持批量删除

---

## [2.0.0] — 2026-08-03

> **产品定位**：让 Agent 的经验、文档、代码沉淀成可复用资产，让下一位 Agent
> 直接读档。详见 [README_CN.md](./README_CN.md)。

### 🧠 四种记忆资产 · 首次完整开源

四类资产从"对话/工作痕迹"里自动沉淀出来：

- **Chat Memory** — 从对话中逐层提取 L0 原始记录 → L1 事实 → L2 场景 → L3
  长期认知；跨会话保留偏好、决策、交互历史。
- **Skill** — 从跑通的任务里提炼可复用 SOP，附版本 / 资源文件 / 触发边界 /
  执行步骤 / 验证规则。新增 Skill 强制归档功能。
- **Wiki** — 把文档变成结构化页面 + 链接图谱（灵感来自 Karpathy 的 LLM 知识库
  实践）。
- **CodeGraph** — 索引仓库的符号 / 文件 / 调用关系 / 影响路径，Agent 改代码
  前先做 impact analysis。新增定时自动同步代码库功能。

### 🎛️ Memory Hub · 面向团队的操作台

管控面板（`agentmemory/memory-hub` 镜像，含 Panel + Knowledge Service）：

- 建 Team / Agent，把资产按 Owner / 版本 / 状态 / 可见性统一管理
- 三级可见性：`private` / `team` / `restricted`（User / Role / Agent ACL），
  外加 `agent` 定向装配
- Agent Loadout：给不同 Agent 绑定不同资产、调整优先级和使用方式
- Wiki + CodeGraph 工坊内置在 Hub，导入代码库/文档就能自动构建
- 管理员（System Admin）现在也可使用资产管理功能
- 面板全面支持中英文切换；统一页面设计风格，优化列表交互和分页体验

### 🔀 Memory Proxy · Agent 挂上记忆的通道

`agentmemory/memory-proxy` 让 Claude Code 等 coding agent 直接用上团队记忆：

- **Anthropic / OpenAI 双协议**：`/claude-code/<spaceId>/v1/messages` 和
  `/v1/chat/completions` 都接
- **首轮引导**：sessionInit 通过 `AskUserQuestion` 让用户选 team / agent /
  task，proxy 记住绑定
- **每轮注入**：把该 agent 的 L2/L3 记忆、matched skill、wiki/code-graph
  拼进 system prompt，转发上游 LLM
- **鉴权**：`x-tdai-user-key` → 内核 `/v3/meta/auth/verify` 换 `user_id`，
  按用户维度控制资产可见性
- Cost Guard 支持为不同 Agent 配置不同模型以降低成本

### 🚀 一条命令拉起完整三件套

三个镜像多架构（`linux/amd64` + `linux/arm64`）已发布到
[Docker Hub `agentmemory`](https://hub.docker.com/u/agentmemory)，公开可拉、
无需登录：

```bash
git clone https://github.com/Tencent/TencentDB-Agent-Memory.git
cd TencentDB-Agent-Memory/deploy/global-images
cp .env.example .env && $EDITOR .env    # 填入两组 LLM 参数
./start-all.sh                          # 一键起
```

`start-all.sh` 首次启动会自动 `init-admin`、生成 admin `sk-mem-...` 并落盘
`.admin-key`；自检 `/v3/meta/auth/verify` 后打印可复制的 `claude` 启动命令。
`stop-all.sh --purge` 彻底清 volume + admin key，方便重置。

详见 [INSTALL_CN.md](./INSTALL_CN.md) / [INSTALL.md](./INSTALL.md)。

### 🧰 官方 SDK

- **TypeScript** — `@tencentdb-agent-memory/memory-sdk-ts-v2`

  ```ts
  import { MemoryClient, SkillClient, MetadataClient } from "@tencentdb-agent-memory/memory-sdk-ts-v2";

  const memory = new MemoryClient({
    endpoint, apiKey, serviceId,
    teamId, agentId, userId,     // v3 严格 isolation：三项必填
  });
  ```

  顶级 export 就是 v3 严格 isolation 版本；老代码走 `.../v2/v3` 子路径也
  能继续用（子路径保留为向后兼容别名）。

- **Python** — `pip install tencentdb-agent-memory-sdk-python`

  ```python
  from tencentdb_agent_memory import MemoryClient                     # 默认（v2 兼容）
  from tencentdb_agent_memory.v3 import MemoryClient, MetadataClient, SkillClient
  ```

### 📖 文档

- 新增 CodeBuddy / Hermes / OpenClaw 接入指南
- 更新安装指南中的角色权限说明

---

## [2.0.0-beta.1] — 2026-07-21

首次公开发布。SemVer 从 `2.0.0-beta.1` 起步（npm 包名迁移到 `-v2` 后缀：
`@tencentdb-agent-memory/memory-tencentdb-v2`、`memory-sdk-ts-v2`）。
Docker 镜像 tag 独立于 npm 版本，本次镜像发的是 `:1.0.0-beta.1`。

> **产品定位**：让 Agent 的经验、文档、代码沉淀成可复用资产，让下一位 Agent
> 直接读档。详见 [README_CN.md](./README_CN.md)。

### 🧠 四种记忆资产 · 首次完整开源

四类资产从"对话/工作痕迹"里自动沉淀出来：

- **Chat Memory** — 从对话中逐层提取 L0 原始记录 → L1 事实 → L2 场景 → L3
  长期认知；跨会话保留偏好、决策、交互历史。
- **Skill** — 从跑通的任务里提炼可复用 SOP，附版本 / 资源文件 / 触发边界 /
  执行步骤 / 验证规则。
- **Wiki** — 把文档变成结构化页面 + 链接图谱（灵感来自 Karpathy 的 LLM 知识库
  实践）。
- **CodeGraph** — 索引仓库的符号 / 文件 / 调用关系 / 影响路径，Agent 改代码
  前先做 impact analysis。

### 🎛️ Memory Hub · 面向团队的操作台

管控面板（`agentmemory/memory-hub` 镜像，含 Panel + Knowledge Service）：

- 建 Team / Agent，把资产按 Owner / 版本 / 状态 / 可见性统一管理
- 三级可见性：`private` / `team` / `restricted`（User / Role / Agent ACL），
  外加 `agent` 定向装配
- Agent Loadout：给不同 Agent 绑定不同资产、调整优先级和使用方式
- Wiki + CodeGraph 工坊内置在 Hub，导入代码库/文档就能自动构建

### 🔀 Memory Proxy · Agent 挂上记忆的通道

`agentmemory/memory-proxy` 让 Claude Code 等 coding agent 直接用上团队记忆：

- **Anthropic / OpenAI 双协议**：`/claude-code/<spaceId>/v1/messages` 和
  `/v1/chat/completions` 都接
- **首轮引导**：sessionInit 通过 `AskUserQuestion` 让用户选 team / agent /
  task，proxy 记住绑定
- **每轮注入**：把该 agent 的 L2/L3 记忆、matched skill、wiki/code-graph
  拼进 system prompt，转发上游 LLM
- **鉴权**：`x-tdai-user-key` → 内核 `/v3/meta/auth/verify` 换 `user_id`，
  按用户维度控制资产可见性

### 🚀 一条命令拉起完整三件套

三个镜像多架构（`linux/amd64` + `linux/arm64`）已发布到
[Docker Hub `agentmemory`](https://hub.docker.com/u/agentmemory)，公开可拉、
无需登录：

```bash
git clone https://github.com/Tencent/TencentDB-Agent-Memory.git
cd TencentDB-Agent-Memory/deploy/global-images
cp .env.example .env && $EDITOR .env    # 填入两组 LLM 参数
./start-all.sh                          # 一键起
```

`start-all.sh` 首次启动会自动 `init-admin`、生成 admin `sk-mem-...` 并落盘
`.admin-key`；自检 `/v3/meta/auth/verify` 后打印可复制的 `claude` 启动命令。
`stop-all.sh --purge` 彻底清 volume + admin key，方便重置。

详见 [INSTALL_CN.md](./INSTALL_CN.md) / [INSTALL.md](./INSTALL.md)。

### 🧰 官方 SDK

- **TypeScript** — `@tencentdb-agent-memory/memory-sdk-ts-v2`

  ```ts
  import { MemoryClient, SkillClient, MetadataClient } from "@tencentdb-agent-memory/memory-sdk-ts-v2";

  const memory = new MemoryClient({
    endpoint, apiKey, serviceId,
    teamId, agentId, userId,     // v3 严格 isolation：三项必填
  });
  ```

  顶级 export 就是 v3 严格 isolation 版本；老代码走 `.../v2/v3` 子路径也
  能继续用（子路径保留为向后兼容别名）。

- **Python** — `pip install tencentdb-agent-memory-sdk-python`

  ```python
  from tencentdb_agent_memory import MemoryClient                     # 默认（v2 兼容）
  from tencentdb_agent_memory.v3 import MemoryClient, MetadataClient, SkillClient
  ```
