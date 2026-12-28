<p align="center"><img src="timbre/icon.png" width="92" alt="听弦 Timbre"></p>

# 听弦 Timbre

在 Cindy 里核对当前模型和智能路由。听弦将宿主报告的配置与本地指纹库的统计候选分开展示，通过原生聊天卡片呈现结果，并按供应商与路由追踪多次检测变化。

[下载安装包](https://github.com/qsoyq/cindy-timbre-plugin/releases/latest) · [English guide](timbre/README.md) · [构建记录](https://github.com/qsoyq/cindy-timbre-plugin/actions/workflows/check.yml) · [Dubias 原理](https://lm.ikale.io/docs/principles/)

在 Cindy 桌面版 0.1.150 或更高版本中导入 `timbre-1.3.0.cindy`，核对权限。也可以解压 CI 的 **timbre-cindy** 产物取得安装包。无需额外密钥。从 1.3.0 之前版本升级时需要确认新增常驻运行（`launch: resident`）、只读供应组视图（`agent.hostTools: usage`）与插件事件（`routineEvents`）声明。安装本身不会发起采样或开启后台巡检。

从 1.2.2 之前版本升级时，请先手动导入一次 v1.2.2 及以上版本。支持 GitHub Release 更新的 Cindy 桌面版可在听弦设置中检查并确认安装后续版本。

## 在目标对话中检测

```text
$timbre 只看当前路由
```

只读当前任务的生效模型、引擎、推理强度、来源类型、智能路由组与待生效变更。不会出题。

### 独立上下文纯文本采样（推荐，更贴近 Dubias）

```text
$timbre 用三个独立任务检测这条路由，再查看联合结果
```

听弦通过 Cindy 新建三个独立工作区的后台任务（若宿主未启用后台任务权限则回退为可见任务），**直接锁定当前会话已解析的具体路由**（引擎、模型、供应商、设备、推理强度与快速模式），不再重走智能路由组负载均衡，避免三个并行任务落到不同源。

每个任务只收到一条纯净的 Dubias 题目，无需在子任务内调用 `$timbre` 或任何工具；任务完成后由插件通过 `getRun` / `readMessages` 与 `get_session_runtime` 自动回收回答、核验路由未发生变更并汇总评分，结束后自动归档后台任务。

```text
$timbre 查看刚才的独立采样进度和结果
```

回到发起对话查询。同一对话有未完成批次时不会重复派发。批次默认在内存中保留 25 分钟，运行中查询会自动续期（最长 45 分钟）。任一子任务的实际路由、账号或配置与发起时的锁定路由不符，或出现重复回答、子任务未完成时，整批中止并丢弃。远端/分享 Codex 场景下，若父对话已开启完全访问则继承权限模式避免后台卡顿，否则保持子任务可见并在启动后长时间无输出时取消隐藏并提示。

### 当前对话采样

```text
$timbre 检测当前模型指纹，列出每组、两两组合和联合排名及耗时
```

当前模型在同一对话中依次回答三题，共约 900 个整数，按正常对话消耗额度。出题阶段不再向模型回显声明路由名，交卷使用随包 `lmfpd-sdk` 的宽容数字提取逻辑（兼容常见分隔符、少量越界或超长输出并自动截断与记录越界数）。插件在开始和每次交卷时读取 `get_session_runtime`，轮次、运行配置版本、模型、供应商、来源设备、账号槽位、路由组或最近切换记录变化时丢弃样本。

每组和两两组合各列前五名，以及联合候选在该子集的排名；同时返回候选原始分、序列特征诊断（`sequence`）及每题有效/越界计数。只在三组有效且评分器校准匹配时显示联合概率，并通过原生聊天卡片直观呈现。

### 历史与来源对比

```text
$timbre 比较最近 20 次检测，按供应商和路由列出一致率、第一候选变化及 Step 5 进入前五的次数
```

默认按时间列出最近 20 条，可选 1～100 条。分组依据包括本机供应商和设备组合的匿名代号、来源类型、路由组名、声明模型、引擎、推理强度、快速模式、采样方式和库版本。均值和候选频次只统计已校准结果，耗时统计所有记录。模型 ID 比对会自动规范化常见供应商前缀（如 `byok-openai-codex/gpt-6.2-sol`）、标签后缀、连字符版本号（如 `claude-opus-4-6`）与库内合并别名（如 `gpt-6.1-sol` → `gpt-6-astra`）；库外模型仍返回空值。

```text
$timbre 清空本机检测历史
```

清空摘要并重置代号，不影响 Cindy 中的对话、未完成的检测或定时任务。

### 分词器交叉验证

```text
$timbre 给我分词器交叉验证的六条探针文本
```

在待测渠道逐条取得原文的实际输入 token 数。保持消息模板、系统提示、工具定义和附加内容完全相同，使用独立请求。按顺序把六个计数发给听弦。工具会扣除相同的固定开销，对比 `o200k_base`、`cl100k_base` 和 `p50k_base` 的本地参考计数。建议对可信渠道重复相同步骤，比较两边兼容的编码。

Cindy 整段上下文用量无法分离单条文本时，听弦会等待实测值。不能用估算值代替。兼容某种编码不能唯一确定模型，未匹配也可能来自模板变化或库外编码。该证据单独展示，不调整数字指纹概率。

### 多目标后台路由巡检（v1.3.0，推荐）

```text
$timbre 查看多目标巡检状态
$timbre 把当前会话路由加入巡检目标，每小时整点按 Asia/Shanghai 巡检一次
```

听弦内建独立于对话的后台巡检状态机，无需维护不断膨胀的长会话或外挂编排脚本：

1. **多目标矩阵与供应组展开**：在插件设置页使用 Cindy 原生模型选择器，或在对话中通过 `timbre_monitor`（`upsert_target` / `from_current_session: true`）显式声明多个监测目标（精确锁定 `agentKind / providerId / model / effort / fastMode / agentDeviceId`）。也可配置供应组目标，采集前通过只读 `get_provider_group` 自动展开活跃成员并按具体路由与可见账号标识去重（注：宿主不暴露跨机/分享的上游账号指纹，跨机成员按 `(providerId, deviceId, model, effort, fastMode)` 去重）。
2. **后台 Cron 状态机**：按 5 段 Cron 与 IANA 时区由插件后台串行或限流（并发 1–2）拉起独立上下文采样，记录 `running / succeeded / partial / failed / timeout / cancelled` 运行态与每个目标的滚动基线。正常轮次不唤醒外层对话 Agent；默认关闭，开启后才启动定时器（`node` 评分进程仍保持 `on-demand`）。
3. **两段式可配置异常判定**：
   - **第一层（确定性硬规则，零额外 Token）**：判定首候选偏离声明模型、声明模型概率跌破下限（`minDeclaredProbability`）、路由漂移、重复样本、超时或有效样本不足；支持连续 N 轮确认（`confirmRounds`）与告警冷却去重（`cooldownMinutes`）。
   - **第二层（灰区与漂移策略）**：支持配置同系近亲容忍组（`siblingGroups`，同组小版本分流标为 `grey_zone / sibling_split` 而非硬告警）、相对近期均值的基线跌幅阈值（`baselineDropThreshold`）、异系次选抬头阈值（`foreignRunnerUpThreshold`），以及可选 `reprobeOnGreyZone`（命中灰区时自动追加一次独立复采确认）。
4. **解耦告警出口与停更自检（Watchdog）**：
   - 不硬编码任何通知渠道，也不引入任意外发 Webhook 权限；异常、恢复、停更与轮次完成均通过**桌面提醒（`notify`）+ 标准插件事件（`routineEvents`：`timbre.anomaly`、`timbre.recovered`、`timbre.stalled`、`timbre.run_completed`）**发出，用户可在 Cindy 自动化中按字段过滤订阅并对接 Bark、飞书、Slack 等任意渠道。
   - 内建单目标与整轮超时自动清理（取消并归档未完成隐藏子任务），并持续追踪 `lastCompletedAt`：超过 `staleWindowMinutes` 未完成巡检（或在电脑休眠/重启恢复在线后检测到停更窗口已超限）时自动发出 `timbre.stalled` 事件与提醒。注：宿主电脑关机、持续休眠或 Cindy 退出期间无法离线触发，恢复在线后会第一时间补报。

### 经典单对话定时检测

```text
$timbre 每天北京时间 09:00 在这个对话检测一次模型指纹，只在异常时提醒
```

保留 `timbre_schedule` 兼容入口：只有明确要求并提供时间与时区才创建绑定当前对话的 Cindy 循环任务，每次在对话内做三题检测并持续消耗额度。多目标长期监控建议优先使用上面的多目标后台巡检（`timbre_monitor`）。

## 局限与数据范围

- 四次快照无法捕获供应商内部隐藏切换。共享对话的历史、任务指令和工具格式也可能影响样本（独立纯文本采样可显著降低这类偏差，但仍受宿主系统提示词影响）。库内概率不能解释为流量占比，不能证明身份或替换行为。
- `sessionContext`、`agent.hostTools.control` 与只读 `agent.hostTools.usage` 用于读取当前任务与采样任务的生效路由以及可选供应组成员。听弦只读观测，不修改模型或路由配置，不读取项目文件，不直接调用供应商 API，不引入任意外网 Webhook。独立采样与后台巡检由 `agent.tasks` 与 `agent.hiddenTasks` 在隔离工作区创建、派发并回收结果；经典单对话定时任务由 `agent.hostTools.scheduler` 创建；事件通知使用 `routineEvents`，轻提示使用 `notify`，结果卡片使用 `card`。
- `node` 在本地出题、评分与规则判定（`on-demand` 按需拉起）。原始回答只在评分进程内临时使用（单轮最长约 15 分钟，独立采样批次运行中自动续期、最长 45 分钟），评分完成或重启即清理。题目和回答可能保留在 Cindy 的正常对话与任务记录中。插件不另行上传样本。
- 本机插件存储 `/kv` 保留巡检配置、目标状态、最近巡检摘要与最多 100 条检测历史摘要，接近 64 KiB 时优先淘汰最早的历史摘要，保留巡检目标与规则配置。历史与插件事件使用带本机随机盐的供应商代号，不写入原始答案、会话、账号或凭证。存储失败时仍返回评分并标记未保存。
- [Dubias](https://github.com/Ikaleio/dubias) 的 `lmfpd-sdk@0.4.0` 和 `lmfpd-data@0.0.1797940686959` 随包分发。参考库构建于 2026-12-22，包含 89 种指纹。构建时用 `gpt-tokenizer@4.1.2` 生成固定计数。三份 MIT 许可随包提供。

## 开发与验证

需要 Node.js 22.15+（推荐 24）、npm、zip 和 unzip。仓库不提交生成的评分库。构建时从锁定依赖中解压并校验数据，运行时不下载。

```sh
npm ci --ignore-scripts
npm test
npm run package
```

产物位于 `dist/timbre-1.3.0.cindy`。使用 Cindy Forge 时先运行 `npm run build`，再选择 `timbre/`。测试使用模拟宿主回执和合成样本，运行真实随包 SDK，不产生线上模型调用。测试通过不代表归因准确率。

当修改 `timbre/ghost.json` 的 `version`（严格高于合并前版本且尚未存在同名 tag/Release）并合入 `main` 后，GitHub Actions 会在测试与打包通过后自动校验产物 SHA-256 并发布对应 `v<version>` Release（附带 `timbre-<version>.cindy`）。PR 与未提升版本号的 `main` 提交不会触发发布。

手动验收时在中英文、明暗主题下核对插件详情、原生聊天卡片与聊天入口。分别在固定模型和智能路由中运行独立采样与当前对话检测，重点检查具体路由锁定、模型 ID 规范化、历史脱敏、定时任务绑定与异常提醒。用完测试调度后在自动化中删除。
