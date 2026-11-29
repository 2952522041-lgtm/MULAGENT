# SimFlow Studio 架构优化与演进方案（Optimization Plan）

> **关联文档**：[README.md](./README.md) | [PROJECT_PLAN.md](./PROJECT_PLAN.md) | [IMPLEMENTATION_SPEC.md](./IMPLEMENTATION_SPEC.md)
> **文档目标**：基于当前仓库实际代码实现，系统梳理架构设计、闭环完整度、调度引擎、仿真性能、前后端同步与工程可维护性方面的可优化点，提供可直接落地的改造设计、分阶段路线图与验收标准。

---

## 实施与验收进度（2026-11-27）

阶段 A、B、C 的 11 项优化已接入当前代码。第 1、2 节保留立项时的代码观察和设计依据，当前实现与验收结果见下表。

| 阶段 | 本次检查前已具备 | 本次补齐并验证 |
|---|---|---|
| A · 仿真反馈与恢复 | 同代早停续跑、按具体仿真尝试传递图片和趋势、按固定提交恢复候选 | 重跑早停重启、重复继续、缺图和同轮多次尝试用例，核对反馈来源与候选 SHA。 |
| B · 并行调度、审阅与实验台 | 基本并行调度和汇合、审查修复、角色策略、按轮审阅、仿真指标与媒体展示 | 独立写分支使用各自工作树并合并真实提交。断点放行、条件路由与汇合共用调度逻辑。补齐私聊只读隔离、单节点重试入口、按文件审阅和合并前目标复核。 |
| C · 同步、资源与工程治理 | 事件索引、流式批处理、异步快照与初版数据库迁移 | Diff 改为按需读取。断线后按序重放或刷新快照。完成工作树和媒体回收、环境缓存手动刷新、38 个 RPC 的共享契约、旧库迁移前备份，以及画布批量自动排版。 |

**本机验收记录**

- 全量类型检查、58 个自动化测试和 Electron 生产构建通过。Agent 会话、审批和续跑场景使用可控适配器。Git、SQLite、WebSocket 使用真实实现。
- 一次 10 秒 MuJoCo 仿真使用 0.002 秒物理步长，生成 4 张关键帧、误差曲线和 61 帧 H.264 视频。使用桌面端启动同一仿真后，在 MuJoCo 实验台验证了视频实际播放和全部 5 张图片的加载。
- 一个包含 1,500 条历史事件的运行，在本机连续 25 次 WebSocket 状态请求中，中位耗时为 0.40 毫秒，P95 为 0.58 毫秒。导出 50 MiB 快照期间，另一运行收到了群聊事件和 207 次状态响应。
- 桌面端对 7 个节点执行自动排版。终止隔离测试的后台进程后，窗口在 324 毫秒内恢复连接，节点坐标与重启前一致。
- 连续 5 次提交复用了同一讨论工作树。按最近 2 个快照清理时，额外保留了较早的最优快照及其视频。删除测试运行后，Git 登记中相应工作树已清除。

数据库现为 v5。为兼容同步打开数据库的调用方式，升级前通过 SQLite 的 `VACUUM INTO` 生成一致备份，再执行迁移事务。自动清理默认保留最近 3 个快照和最优快照，手动清理可删除非最优视频。`simConfigPath` 作为旧工作流的预留字段，执行配置来自节点的 `simCommand` 和仿真参数。

---

## 1. 立项时的架构评估

当前项目已搭建起相当扎实的多 Agent 本地编排基础：
- **清晰的 Monorepo 分层**：`protocol`、`db`、`worktree`、`adapters`、`engine`、`daemon`、`desktop` 职责边界明确。
- **Daemon 与桌面 UI 解耦**：通过本地受鉴权 WebSocket 与受限 Electron Preload IPC 通信，支持后台长时任务独立演进。
- **持久化与并发防错基础完善**：SQLite WAL、`generation` 代号隔离、`fencing_token` 写锁租约、幂等 `activation_key`、两阶段共享群聊游标同步以及旁置 Watchdog 巡检均已具备雏形。

首批按 **OPT-05 → OPT-01 → OPT-02 的候选恢复** 实施。用同一条串行工作流验证早停后能否继续下一轮、架构师能否看到触发反馈的那次仿真，以及用户能否取回表现最好的那版代码。累计 Diff 和安全合并随后独立交付。

以下 11 项按主题编号列出，跨阶段的子项分别标注优先级。

| 编号 | 优化主题 | 优先级 | 所属维度 | 主要涉及模块 | 预期收益 |
|---|---|---|---|---|---|
| OPT-01 | 打通仿真多模态视觉反馈与跨轮收敛趋势 | **P0** | 核心闭环 | `daemon/agent-executor.ts`, `daemon/server.ts`, `engine/workflow-engine.ts` | 让架构师真正“看曲线 + 看关键帧 + 看历次趋势”迭代 |
| OPT-02 | 最优候选恢复、累计 Diff 与安全合并 | **P0 候选恢复 / P1 Diff 与合并** | 核心闭环 | `worktree/worktree-manager.ts`, `daemon/server.ts`, `desktop/CenterViews.tsx` | 按具体仿真记录取回代码，审阅累计变更并合并 |
| OPT-03 | 可选角色只读隔离与工具审批 | **P1** | 安全与隔离 | `adapters/policy-engine.ts`, `daemon/agent-executor.ts`, `daemon/server.ts` | 项目可显式启用角色只读，工具审批界面与实际能力一致 |
| OPT-04 | 调度引擎支持真并行与显式汇合（Join） | **P1** | 编排引擎 | `engine/workflow-engine.ts`, `engine/graph-validator.ts`, `protocol/types.ts` | 释放多检门禁/并行分支能力，消除 Diamond 拓扑重复触发 |
| OPT-05 | 修复指标方向、早停恢复与历史窗口重复触发 | **P0 恢复与指标 / P1 错误指纹** | 编排引擎 | `engine/circuit-breakers.ts`, `engine/workflow-engine.ts`, `db/store.ts` | 同代续跑下一轮，按同一指标方向评估趋势与最优候选 |
| OPT-06 | 增强审查 JSON 容错、外部会话恢复与参数热编辑 | **P1** | 容错与易用性 | `daemon/agent-executor.ts`, `daemon/server.ts`, `engine/workflow-engine.ts` | 降低整轮误失败率，解耦私聊与画布编辑锁，支持单步重试 |
| OPT-07 | 优化 `simflow_eval.py` 关键帧渲染开销与物理指标 | **P1** | 仿真性能 | `templates/mujoco_harness/simflow_eval.py` | 避免物理步内高频离屏渲染，大幅提升仿真 RTF |
| OPT-08 | 补齐仿真实验室媒体预览、收敛曲线与实时日志/工具流 | **P1** | 可观测性 | `desktop/main/index.ts`, `desktop/CenterViews.tsx`, `desktop/useAppStore.ts` | 消除长耗时仿真与编码黑盒感，内联回放视频与曲线 |
| OPT-09 | 优化全量状态拉取、SQLite 索引、RAF 批处理与 WS 重连 | **P2** | 性能与稳定性 | `db/schema.ts`, `db/store.ts`, `daemon/server.ts`, `desktop/main/index.ts`, `desktop/useAppStore.ts` | 消除 `run_events` 全表扫描，支持断线自动追平与流畅流式渲染 |
| OPT-10 | 异步化快照导出、缓存环境探测并治理磁盘泄漏 | **P2** | 资源与生命周期 | `worktree/worktree-manager.ts`, `adapters/mujoco-runner.ts`, `daemon/server.ts` | 避免卡死 Daemon 事件循环，回收遗留 worktree 与旧快照 |
| OPT-11 | 拆分超巨型模块、统一 Zod RPC 契约与 DB 迁移机制 | **P2-P3** | 工程可维护性 | `desktop/GraphEditor.tsx`, `daemon/server.ts`, `protocol/`, `db/store.ts` | 提升代码可维护性、端到端类型安全与平滑版本升级能力 |

---

## 2. 详细优化方案

### 维度一：核心闭环与权限边界（P0–P1）

#### OPT-01：打通仿真多模态视觉反馈与跨轮收敛趋势

- **现状与代码依据**：
  - [codex-adapter.ts](./packages/adapters/src/codex-adapter.ts#L302-L304) 与 [agy-adapter.ts](./packages/adapters/src/agy-adapter.ts#L417-L421) 均已完整实现 `TurnInput.images` 传递，Watchdog 巡检也已通过第 5 参数向 `runTurn` 传入 `snapshot.previewImagePaths`（[agent-executor.ts](./packages/daemon/src/agent-executor.ts#L233-L244)）。
  - 但主工作流执行 [agent-executor.ts](./packages/daemon/src/agent-executor.ts#L438) 调用 `this.runTurn(...)` 时**未传入 `images` 参数**，导致架构师和开发 Agent 无法看到仿真关键帧与误差曲线图。
  - [server.ts](./packages/daemon/src/server.ts#L576) 在构造单种子仿真输出 `artifacts` 时仅写入 `metrics.json` 与 `keyframes`，遗漏了 `plots`（如 `plots/eval_summary.png`）。
  - 引擎已把每次尝试的提交 SHA、主指标、诊断、曲线图和关键帧存入 SQLite。架构师提示词目前只拼入当前信封的报告。见[仿真落库](./packages/engine/src/workflow-engine.ts#L615-L639)与[提示词构造](./packages/daemon/src/agent-executor.ts#L434)。
- **潜在影响**：
  - 视觉模型无法直观识别机械臂穿模、震荡发散、急转弯丢同步等空间物理异常。
  - 一旦关闭 `reuseSession`、重启 Daemon 或跨 `generation` 重规划，架构师缺乏历史调参轨迹，容易在无效参数空间内来回打转。
- **改造方案**：
  1. **补齐 `artifacts` 与视觉图片筛选**：
     - 在 [server.ts](./packages/daemon/src/server.ts#L519) 与 [L576](./packages/daemon/src/server.ts#L576) 中将 `report.artifacts.plots` 一并纳入 `artifacts`。
     - 在 `AgentExecutor.run()` 中新增 `collectVisualFeedbackImages(ctx, artifactsRoot, supportsVision)`：优先选取 `eval_summary.png` + 最多 4 张存在且在 `artifactsRoot` 白名单内的 `keyframes`（总数限制 5 张以内，防止超 Token 预算），通过 `runTurn(..., images)` 传入。
  2. **从 SQLite 生成趋势表**。仿真信封携带本次 `sim_iterations.id`，沿反馈边传到架构师。用该记录选图，从 `store.listSimIterations(run.id)` 读取当前代最近 8 轮，在提示词中标出轮次、尝试号、提交 SHA、主指标、通过状态、最优尝试和简短诊断。同轮有多次尝试时保留区分，同一指标的改善方向沿用 OPT-05。需要导出时再用同一查询生成 `summary_history.json`。
- **验收标准**：
  - 仿真未达标并回流时，断言视觉适配器实际收到触发反馈那次尝试的曲线图和关键帧，提示词中的轮次、尝试号及 SHA 与图片所属记录一致。
  - 第 2 轮起可从提示词读出指标趋势和当前代最优尝试。缺图或模型仅支持文本时仍提供趋势与诊断。关闭会话复用或重启 Daemon 后，相同 SQLite 记录生成相同的历史摘要。

---

#### OPT-02：补齐累计 Diff、安全合并与最优候选恢复

- **现状与代码依据**：
  - [workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L971) 在收敛达标后将 Run 置为 `awaiting_merge`，并已在 [L642-L648](./packages/engine/src/workflow-engine.ts#L642-L648) 计算持久化 `best_iteration`。
  - [worktree-manager.ts](./packages/worktree/src/worktree-manager.ts#L221-L233) 已经实现了非破坏性回滚方法 `createCandidateFromSha`，但在 [server.ts](./packages/daemon/src/server.ts) 中未被任何 RPC 暴露。
  - [server.ts](./packages/daemon/src/server.ts#L716-L727) 的 `runState()` 仅读取最近一次执行的 `changes.patch`；前端 [CenterViews.tsx](./apps/desktop/src/renderer/src/components/CenterViews.tsx#L5-L24) 仅用 `<pre>` 展示这段局部 patch，没有合并或恢复按钮。
- **潜在影响**：
  - 用户审阅 Diff 时看不到从 Run 起点到当前 `HEAD` 的全部累计变更，存在漏审早期轮次修改的风险。
  - 同一轮可产生多次仿真记录，各自有 `attempt`、指标和 `commit_sha`。`best_iteration` 只保存轮号，按轮号取最后一条记录可能恢复到另一次尝试的代码。见[尝试编号与提交记录](./packages/engine/src/workflow-engine.ts#L609-L625)。
- **改造方案**：
  1. **首批交付候选恢复**。OPT-05 选出具体的 `sim_iterations` 记录。`MuJoCoLabView` 展示其代、轮次、尝试号、指标和提交 SHA，默认选中最优记录，也允许手动选择其他历史记录。`runs/checkoutCandidate` 接收 Run ID 和仿真记录 ID，校验归属并用记录中的固定提交 SHA 调用 `createCandidateFromSha()`。旧记录若只保存了 `HEAD` 或提交已不可用，提示该记录无法精确恢复。
  2. **后续独立交付累计 Diff 和合并**。创建 Run 时持久化 `provisionRunWorktree` 返回的 `baseSha`。随字段交付旧库迁移，历史 Run 若无法确认起点，界面提示累计 Diff 缺少基线。
     - `runs/diff`：支持 `mode: "cumulative" | "latest" | "iteration"`，返回文件级汇总（增删行数、文件名）与按需截断/优先排序后的 Diff（过滤 `package-lock.json`、`yarn.lock`、二进制和 `.simflow/`）。
     - `runs/mergeToTarget`：先检查目标仓库工作区是否干净，通过 `git merge-tree`（或临时索引预演）验证无冲突并展示影响文件清单，用户二次确认后合并目标 SHA 并更新状态为 `completed`。
- **验收标准**：
  - 首批用同轮两个不同 SHA 的尝试验收，安排较早那次指标更优。点击“从最优结果创建候选分支”后，候选工作树的 `git rev-parse HEAD` 等于较早那次的 SHA，原工作树中的未提交文件仍保留。
  - 后续验证 `DiffReviewView` 可切换累计与单轮 Diff、按文件跳转，并可在 `awaiting_merge` 或 `exhausted` 时对选定提交执行带冲突预检的合并。

---

#### OPT-03：落实角色权限边界与 `PolicyEngine` 接线

- **现状与代码依据**：
  - [agent-executor.ts](./packages/daemon/src/agent-executor.ts#L376-L391)：所有工作流 Agent（包括架构师和审查员）都运行在可写 `run.worktree_path`，硬编码 `sandboxMode: "danger-full-access"` 和 `mode: "auto"`；且在 [L303-L304](./packages/daemon/src/agent-executor.ts#L303-L304) 对所有 `approval_request` 自动放行 `allow_once`。
  - [agent-executor.ts](./packages/daemon/src/agent-executor.ts#L443-L447)：任何角色结束后都会调用 `commitSnapshot`，意味着架构师或审查员如果顺手修改了代码，改动会被直接提交进分支。
  - [policy-engine.ts](./packages/adapters/src/policy-engine.ts#L54) 的 `evaluateToolPolicy` 未被任何生产模块引用；[server.ts](./packages/daemon/src/server.ts#L1010-L1014) 的 `decisions/respondApproval` 恒返回 `{ resolved: false }`，而前端 [App.tsx](./apps/desktop/src/renderer/src/App.tsx#L220-L224) 仍保留了相关 UI 按钮。
- **潜在影响**：
  - “架构师只出方案、主开发改代码、审查员独立只读审阅”的角色分工缺乏工程硬约束，审查员可能直接改代码或污染工作树。
  - 审批链路存在前后端死代码，易造成维护误判。
- **改造方案**：
  1. **引入两档权限策略（项目/Run 级可配）**：
     - **全权限（默认）**。现有项目和未显式设置策略的 Run 沿用当前用户的完全访问权限及现有工作树提交流程。见 [README 权限约定](./README.md#L7)。
     - **角色只读隔离（显式开启）**：
       - `architect` 与非重构 `reviewer` 在 `frozenTree()` 物理只读快照目录运行（无需抢占工作树写锁），并在 Codex 侧传入 `sandboxMode: "read-only"`，在 AGY 侧按需启用 `--sandbox` 与 `mode: "plan"`；结束后不调用 `commitSnapshot`。
       - `lead_dev` 与重构模式 `reviewer` 才申请 `worktree_leases` 写锁并在可写工作树运行。
  2. **打通或清理审批链路**：
     - 若启用交互审批，将 `evaluateToolPolicy` 接入 `AgentExecutor.runTurn` 的 `approval_request` 回调：`AUTO_ALLOW` / `AUTO_DENY_WITH_FEEDBACK` 自动裁决，`ASK_HUMAN` 写入 `pending_decisions(kind='approval')` 并通过 `decisions/respondApproval` 回调到对应 `adapter.respondApproval`（校验 `connectionEpoch`）。
     - 若明确不需要工具级人工审批，则删除 `decisions/respondApproval` 空壳与前端冗余按钮，避免死路径。
- **验收标准**：
  - 用现有未配置策略的项目验证全权限运行与提交，再显式开启角色只读，验证架构师和普通审查员只能读取源码，主开发仍可提交。
  - 工具级审批的按钮和 RPC 与所选实现一致。交接断点和人工门禁仍可独立放行。

---

### 维度二：工作流引擎、容错与熔断算法（P0–P1）

#### OPT-04：调度引擎支持真并行与显式汇合（Fan-out / Join）

- **现状与代码依据**：
  - [workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L415) 通过 `if (this.activeExecutions.has(runId)) return false` 将同一 Run 强制串行化。
  - `WorkflowGraphSchema` 已定义 `worktreeMode: "per_dev_branch"`（[types.ts](./packages/protocol/src/types.ts#L144)），`control.router` 也支持 `routingMode: "all_matches"`，但实际并未并发执行。
  - 当多条上游边汇入同一目标节点（Diamond 拓扑）时，因 `activationKey` 包含 `from:${sourceExec.id}`（[workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L987)），目标节点会被重复执行多次且每次仅得到单路输入。
- **潜在影响**：
  - 无法并行跑 `pytest` + `ruff` + `reviewer` 或多组仿真实验，拖慢整体闭环耗时。
  - 用户在自由画布中一旦画出“分叉再合并”拓扑，会产生非预期的重复调用与上下文割裂。
- **改造方案**：
  1. **细化并发控制粒度**：
     - 将 `activeExecutions` 从 `Map<runId, AbortController>` 改为 `Map<runId, Map<executionId, AbortController>>`。
     - `claimNextReadyExecution` 按实际工作树和生效的权限策略控制并发。冻结快照中的检查、仿真及显式隔离的只读 Agent 可在 Run 并发上限内领取。全权限架构师、审查员及其他可写节点通过 `worktree_leases` 串行使用同一工作树，或在 `per_dev_branch` 模式下各用独立工作树并在下游汇合。
  2. **引入显式 `control.join`（ContextMerger）节点**：
     - 定义入边归并键 `gen:${generation}:iter:${iteration}:rev:${reviewAttempt}:join:${targetNodeId}`，收到任一上游完成信号时将对应信封写入归并槽，待该批次所有活跃分支到达（支持 `all` / `any` 策略）后聚合为统一 `HandoffEnvelope` 再触发下游。
     - 在 [graph-validator.ts](./packages/engine/src/graph-validator.ts) 中检查并行分叉汇入普通节点的拓扑，提示用户改用 `control.join`。
- **验收标准**：
  - 同一 Run 中 `pytest` 与 `ruff` 两个 `check.shell` 节点可并发执行，总耗时近似 `max(t1, t2)` 而非 `t1 + t2`。
  - Diamond 拓扑经 `control.join` 汇合后，下游节点仅执行一次并获得完整的多路汇总结果。

---

#### OPT-05：按指标方向选优，修复早停后的同代续跑

- **现状与代码依据**：
  - **硬编码最小化**：[workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L645)（`b.value < a.value`）和 [circuit-breakers.ts](./packages/engine/src/circuit-breakers.ts#L59-L67) 仅按“数值越小越好”计算改善率与恶化率。
  - **点击继续可能从入口重跑**。LoopGate 已完成，早停分支把 Run 置为 `paused`，随后直接返回。下一轮反馈边尚未入队。在单反馈链中，若当前代已无待执行节点，点击继续会递增 `generation` 并从入口派发。见[早停和反馈派发](./packages/engine/src/workflow-engine.ts#L828-L845)与[暂停恢复逻辑](./packages/engine/src/workflow-engine.ts#L361-L403)。
  - **历史窗口会遮住新结果**。即使同代成功进入下一轮，算法也会在扫描到首次触发停滞或恶化的旧样本时返回，无法评估最新一轮的改善。见[早停判定](./packages/engine/src/circuit-breakers.ts#L57-L82)。
  - **错误指纹未持久化**：`errorSignaturesByRun` 仅保存在内存 `Map`（[workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L93)），Daemon 重启后计数清零。
- **改造方案**：
  1. **支持双方向指标优化**：
     - 在 `LoopGate` / `Sim` 节点配置中新增 `metricDirection?: "minimize" | "maximize"`（未显式配置时，对 `pass_rate` / `success_rate` / `reward` / `score` / `realtime_factor` 默认推断为 `maximize`，其余默认 `minimize`）。
     - 早停、趋势表和最优候选共用同一套方向与有效样本规则。按当前代、同一主指标比较有效尝试，返回胜出的 `sim_iterations.id` 及其提交 SHA，保留 `best_iteration` 用于显示轮号。旧 Run 可用已有仿真记录按同一规则重算。
  2. **持久化早停位置，沿原反馈边继续**。早停时在同一事务中记录暂停状态、代和触发早停的门控执行 ID。点击继续时恢复该执行的输入与反馈，只推进一次轮次。调度事务消费这条暂停记录，使用已有幂等激活键派发下一轮。Daemon 重启和重复点击都能识别已经派发的执行。
  3. **只对最新一轮作出早停决定**。保留历史最优值作为比较基线，人工放行后从下一轮重新累计停滞次数。已确认的旧窗口不再次触发暂停，新一轮的实际恶化仍可触发早停。
  4. **后续持久化错误指纹**：
     - 将每次失败的 `error_signature` 存入 `node_executions.result_json`，查询最近 `N` 条同代失败记录替代内存 `errorSignaturesByRun`。
- **验收标准**：
  - 同时覆盖 `minimize` 和 `maximize`。误差从 0.08 降到 0.05、通过率从 0.5 升到 0.8 时，趋势与最优候选均指向改善后的尝试。通过率从 0.9 降到 0.3 时能触发恶化判断。
  - 用界面“继续”操作调用的 `workflow/start` 验收单反馈链。第 3 轮早停，人工继续后在**同一代**沿原反馈边仅派发一次第 4 轮。第 4 轮明显改善时正常推进。另测暂停期间重启 Daemon 和重复提交同一继续请求，检查代号、轮次及执行次数。

---

#### OPT-06：增强审查 JSON 容错、外部会话恢复与参数热编辑

- **现状与代码依据**：
  - **脆弱的 JSON 解析**：[agent-executor.ts](./packages/daemon/src/agent-executor.ts#L562-L569) 的 `parseReview` 仅去除首尾代码块围栏后直接 `JSON.parse`，若审查员输出前后带解释文本会直接抛错中止 Run；而已实现的 `runAgyStructuredTask`（`--json-schema`）([agy-adapter.ts](./packages/adapters/src/agy-adapter.ts#L611)) 未被接线。
  - **画布编辑锁过粗**：[server.ts](./packages/daemon/src/server.ts#L916-L917) 在存在任意 `node_executions` 时即永久锁死 `workflow/editGraph`。由于私聊消息也调用 `enqueueNodeExecution`（[workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L141)），用户给节点发一条私聊就会把尚未启动的画布锁成只读；工作流暂停期间也无法微调 `passExpression`、`timeoutSeconds` 或 `instructions`。
  - **会话恢复与单节点重试缺失**：`AgentExecutor.sessions` 仅在内存维护，Daemon 重启后没有用 `node_sessions.external_session_id` 调 `adapter.resumeSession()`；且 Run 进入 `failed` 后，再次启动会 `bumpRunGeneration` 从头执行（[workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L375-L379)）。
- **改造方案**：
  1. **结构化输出双保险**：
     - 为 `parseReview` 增加均衡花括号 JSON 片段提取（与 `parseWatchdogVerdict` 统一为公共 `extractJsonObject` 工具）。
     - 若首次解析/Schema 校验失败，向同一会话自动发送 1 次轻量格式修复 Turn（附具体 Zod 报错字段），仅二次仍失败才中止。
     - 对 AGY 审查节点提供可选 `structuredOutput: true`，底层直接走 `runAgyStructuredTask` + 自动生成 JSON Schema 文件。
  2. **私聊解耦与参数热更新**：
     - 私聊 Turn 不再写入工作流调度表 `node_executions`（改为与伴随节点一致，基于 `agent_turns` + 按节点队列执行），彻底避免私聊污染工作流状态和锁死画布。
     - 将 `workflow/editGraph` 拆为两类权限：拓扑变更（增删改连线/节点/入口）要求无活跃工作流执行；节点参数更新（`instructions`、`timeoutSeconds`、`passExpression`、`seedCount`、`watchdog*` 等）在 `aligning` 和 `paused` 状态均允许热编辑，从下次节点执行生效。
  3. **外部会话续接与单节点重试**：
     - `AgentExecutor` 建会话前先读取 `node_sessions.external_session_id`，若 `reuseSession !== false` 且适配器支持恢复，则先尝试 `adapter.resumeSession()`，失败再新建并自动补充最近共识与核心工件摘要。
     - 新增 `workflow/retryExecution` RPC：允许对处于 `failed` / `interrupted` 的节点保留原输入信封重新派发，而不强制重跑前置已完成节点。
- **验收标准**：
  - 审查员输出包含解释文本 + JSON 时可稳定解析；纯文本非 JSON 时可通过一次自动修复 Turn 恢复。
  - 未启动工作流前发送私聊不再锁定画布；暂停态可调整 `passExpression` 与 `timeoutSeconds` 后继续运行。
  - Daemon 重启后可通过 `resumeSession` 恢复原 Codex/AGY 会话或自动平滑重建。

---

### 维度三：MuJoCo 仿真性能与实验台可观测性（P1-P2）

#### OPT-07：优化 `simflow_eval.py` 关键帧渲染开销与物理指标

- **现状与代码依据**：
  - [simflow_eval.py](./templates/mujoco_harness/simflow_eval.py#L311-L328) 在物理步进 `while data.time < cfg.duration_sec` 主循环内，每当刷新 `min_pair_dist` 或 `peak_err` 时都**立刻执行 `capture_frame()`**（`renderer.update_scene(data)` + `renderer.render()`）。
  - 在仿真起步阶段，误差或最小间距往往连续数百步单调更新，导致每一步都触发昂贵的 GPU/CPU 离屏渲染，严重拉低仿真速度（尤其在 OSMesa 软件渲染下可能慢 10 至 50 倍）。
  - 规范 §6.2 中提及的 `mjENBL_ENERGY` 总机械能跳变检测、调节时间（Settling Time）与超调量尚未实现。
- **改造方案**：
  1. **延迟状态回放渲染**：
     - 主循环内发现新的 `peak_err` 或 `min_pair_dist` 时，仅保存轻量的 `SnapshotState(time, qpos.copy(), qvel.copy(), mocap_pos/quat)`（几 KB 内存），完全不在极值更新路径中调 `renderer.render()`。
     - 循环结束后，复用 `mj_forward(model, replay_data)` 对记录的 `t_peak_err` 与 `t_min_dist` 两个时刻各渲染 1 次即可，做到 0 冗余渲染帧。
     - 对 `frames` 视频采集也可改为边步进边流式写入 `imageio.get_writer`（而非把整段视频所有未压缩 RGB 帧全部缓存在内存 `frames: list[np.ndarray]` 中，避免长仿真 OOM）。
  2. **完善控制与物理健康指标**：
     - 检测并可选开启 `mjENBL_ENERGY`，监测 `data.energy[0] + data.energy[1]` 相对步长内的非物理能量暴涨。
     - 新增可配置误差带 `settling_band_m` 与驻留时长 `settling_dwell_sec`，输出 `settling_time_sec` 和 `overshoot_ratio`。
- **验收标准**：
  - 10s 仿真（`dt=0.002s`）开启渲染时，关键帧渲染调用次数从 O(步数) 降为恒定 4 次，内存占用不再随视频时长线性暴涨。

---

#### OPT-08：补齐仿真实验室媒体预览、收敛曲线与实时日志/工具流

- **现状与代码依据**：
  - 后端持续广播 `sim_log`、`check_log`（[server.ts](./packages/daemon/src/server.ts#L187-L188)、[L498](./packages/daemon/src/server.ts#L498)）以及 `tool_call_start` / `tool_call_end`（[agy-adapter.ts](./packages/adapters/src/agy-adapter.ts#L538-L562)），但 [useAppStore.ts](./apps/desktop/src/renderer/src/store/useAppStore.ts#L283-L387) 全部忽略未处理。
  - [CenterViews.tsx](./apps/desktop/src/renderer/src/components/CenterViews.tsx#L206-L348) 中的 `MuJoCoLabView` 只展示了表格与文本文件路径，无法直接看 `rollout.mp4`、`eval_summary.png`、4 张关键帧、运行中 `live_preview.png`，也缺少跨轮收敛曲线图和本地 3D Viewer 启动入口。
- **改造方案**：
  1. **安全本地工件媒体协议**：
     - 在 [apps/desktop/src/main/index.ts](./apps/desktop/src/main/index.ts) 注册 `protocol.handle("simflow-artifact", ...)`，严格校验请求路径位于当前已注册项目的 `.simflow/runs/` 目录内（防 `..` 和软链接逃逸），支持 HTTP `Range` 请求以便 HTML5 `<video>` 拖拽播放 `rollout.mp4`。
  2. **增强 `MuJoCoLabView` 科研看板**：
     - 顶部增加跨轮次指标收敛折线图（可先用零依赖响应式 SVG 折线图实现，或按需引入 ECharts，标出通过阈值虚线和 `best_iteration` 高亮点）。
     - 选中任意轮次（或多种子中的任意种子）后，直接内联渲染 `eval_summary.png`、`rollout.mp4` 播放器、4 张关键帧缩略图与放大查看器；仿真运行中实时轮询展示 `live_preview.png` 与最新 `heartbeat.json` 指标（`sim_time`、`looping_ratio`、`error_trend`）。
     - 提供 `[打开本地 3D Viewer]` 按钮，通过受控 RPC 在对应 Conda 环境与冻结快照下启动 `mujoco.viewer`。
  3. **消费实时过程事件**：
     - 在 `useAppStore` 为当前 Run 维护环形缓冲（如最多保留 500 行）接收 `sim_log` / `check_log`，在仿真或门禁卡片/实验台底部提供可折叠实时终端输出面板。
     - 消费 `tool_call_start` / `tool_call_end`（同时在 `codex-adapter.ts` 补齐 Codex 工具调用事件映射），在右侧 Agent 小窗渲染可折叠的工具执行胶囊（命令/文件读写状态与耗时）。
     - 在 `GroupChatView` 与 `AgentPrivateView` 增加“智能自动滚底”（用户在底部时随流自动跟随，手动上滑查看历史时不抢夺滚动条）。
- **验收标准**：
  - 在 `MuJoCo` 标签页可直接播放 `rollout.mp4`、查看 `eval_summary.png` 和 4 张关键帧，且外部非法路径请求被协议处理器拒绝。
  - 仿真与编码期间，前端实时可见 stdout/stderr 日志和工具调用进度条。

---

### 维度四：性能、资源回收与通信同步机制（P2）

#### OPT-09：优化全量状态拉取、SQLite 索引、RAF 批处理与 WS 重连

- **现状与代码依据**：
  - **全表扫描 `run_events`**：[server.ts](./packages/daemon/src/server.ts#L735) 的 `lastEvent: store.listRunEventsAfter(runId, 0).at(-1)` 会查出该 Run 全部历史事件并逐条 `JSON.parse`，只为取最后一条。
  - **过重的状态刷新**：[useAppStore.ts](./apps/desktop/src/renderer/src/store/useAppStore.ts#L355-L358) 每次收到任意 `run_event` 均触发一次完整 `runs/state` RPC，重复传输全部 `roomMessages`、`turns`、`simIterations` 与最大 200KB 的 `diff`。
  - **缺少关键查询索引**：[schema.ts](./packages/db/src/schema.ts#L168-L171) 缺少 `agent_turns`、`sim_iterations`、`pending_decisions(execution_id)` 索引；[store.ts](./packages/db/src/store.ts#L466-L476) 的 `firstFollowUpRoomSeq` 对 JSON 字段做 `json_extract` 扫描。
  - **流式渲染未统一批处理**：[useAppStore.ts](./apps/desktop/src/renderer/src/store/useAppStore.ts#L312-L329) 的 `clarification_event` 每个 delta 直接 `set()`，未走下方 `agent_event` 的 `requestAnimationFrame` 批处理。
  - **WS 断线无自愈**：[apps/desktop/src/main/index.ts](./apps/desktop/src/main/index.ts#L79-L90) 在连接断开后直接报错，不会自动重连，也未调用已写好的 `runs/replayEvents` 补齐断线期间事件。
- **改造方案**：
  1. **SQLite 精准查询与索引补齐**：
     - 新增 `store.getLastRunEvent(runId)`：`SELECT * FROM run_events WHERE run_id = ? ORDER BY seq DESC LIMIT 1`。
     - 补充复合索引：
       ```sql
       CREATE INDEX IF NOT EXISTS idx_agent_turns_run_node ON agent_turns(run_id, node_id, started_at);
       CREATE INDEX IF NOT EXISTS idx_agent_turns_exec ON agent_turns(execution_id);
       CREATE INDEX IF NOT EXISTS idx_sim_iterations_run_gen ON sim_iterations(run_id, generation, iteration);
       CREATE INDEX IF NOT EXISTS idx_pending_decisions_exec ON pending_decisions(execution_id, state);
       ```
     - 在 `workflow_runs` 记录 `last_terminal_room_seq`（进入 `awaiting_merge` / `completed` / `exhausted` 时写入当前最大 `room_messages.seq`），将 `firstFollowUpRoomSeq` 变为纯索引范围查询。
  2. **增量事件同步与统一 RAF 缓冲**：
     - 将 `runs/diff` 拆为独立按需接口（仅在切换到 Diff Tab 或 `node_execution_completed` 产生新 `commitSha` 时拉取）；常见 `run_event`（如 `room_message`、`node_execution_started`、`workflow_paused`）优先在前端 store 做增量更新，减少全量 `runs/state` 调用。
     - 将 `clarification_event` 与 `agent_event` 合并进同一个 RAF 帧批处理器。
  3. **主进程断线退避重连**：
     - 在 Electron 主进程维护 Daemon 连接状态机（指数退避重连；若子进程异常退出则按策略重启并重新握手）。
     - 重连成功后，前端携带本地 `lastEventSeq` 调用 `runs/replayEvents` 补发漏掉的事件（若缺失跨度过大则兜底拉取一次快照）。
- **验收标准**：
  - `runState()` 不再扫描整张 `run_events` 表；单次 `runs/state` 在 1000+ 事件 Run 下耗时低于 10ms。
  - 模拟断开本地 WS 后 3 秒内自动恢复连接，且断线期间产生的事件无丢失。

---

#### OPT-10：异步化快照导出、缓存环境探测并治理磁盘泄漏

- **现状与代码依据**：
  - **同步阻塞事件循环**：[worktree-manager.ts](./packages/worktree/src/worktree-manager.ts#L238-L260) 的 `exportReadOnlySnapshot` 使用 `execFileSync("git", ...)`、`execFileSync("tar", ...)` 与同步递归 `chmodSync`；[workflow-engine.ts](./packages/engine/src/workflow-engine.ts#L147-L152) 每次发言全量同步重写 `room_transcript.jsonl`。
  - **Worktree 与快照无限堆积**：[worktree-manager.ts](./packages/worktree/src/worktree-manager.ts#L108-L116) 的 `discussionWorktree` 每次 `HEAD` 变化都会创建新的 detached worktree（`~/.simflow/worktrees/<runId>-room/<sha>`）且永不删除；`.simflow/runs/<id>/snapshots/<sha>` 同样无清理机制；全局缺少删除 Run/Project 及 `git worktree prune` 接口。
  - **冷启动重复探测**：每次运行仿真或门禁都会重新跑 `discoverCondaEnvironments()`（[server.ts](./packages/daemon/src/server.ts#L176)、[L227](./packages/daemon/src/server.ts#L227)）以及 `probeMuJoCoGlBackend()`（[mujoco-runner.ts](./packages/adapters/src/mujoco-runner.ts#L199)），每次白白增加数秒子进程启动开销。
- **改造方案**：
  1. **全面异步化重 IO**：
     - 将 `exportReadOnlySnapshot` 改为 `execFileAsync` + `fs/promises` 异步遍历（同时针对悬空软链接改为跳过或告警而非直接导致快照崩溃）。
     - `room_transcript.jsonl` 改为异步追加单行（`appendFile`），并在文件不存在时从 SQLite 一次性重建。
  2. **TTL 探测缓存**：
     - 在 Daemon 维护 Conda 环境列表与 `(condaBin, condaEnv) -> glBackend` 的内存缓存（TTL 5 分钟，同时支持用户点击“刷新环境”手动失效）。
  3. **磁盘生命周期管理**：
     - `discussionWorktree` 在切换到新 `sha` 时，优先对已有空闲讨论 worktree 执行 `git checkout --detach <sha>` 复用（而不是为每个 SHA 新建一个目录），大幅减少 worktree 数量。
     - 新增 `runs/delete` / `runs/pruneArtifacts` RPC：安全终止关联任务 -> `git worktree remove --force` + `git worktree prune` -> 清理只读快照与非最优轮次的大体积视频，并支持保留最近 K 个快照的自动 GC 策略。
- **验收标准**：
  - 导出 50MB 仓库只读快照期间，Daemon WebSocket 心跳与另一 Run 的流式输出无卡顿。
  - 同一 Run 经过 5 轮提交与群聊后，`~/.simflow/worktrees` 仅保留固定个数的 worktree，无遗留目录泄漏。

---

### 维度五：工程可维护性与契约整洁度（P2-P3）

#### OPT-11：拆分超巨型模块、统一 Zod RPC 契约与 DB 迁移机制

- **现状与代码依据**：
  - **超大单文件影响演进效率**：[GraphEditor.tsx](./apps/desktop/src/renderer/src/components/GraphEditor.tsx) 1,902 行、[workflow-engine.ts](./packages/engine/src/workflow-engine.ts) 1,291 行、[server.ts](./packages/daemon/src/server.ts) 1,148 行、[store.ts](./packages/db/src/store.ts) 1,044 行。
  - **手写 RPC 校验与隐式类型**：[server.ts](./packages/daemon/src/server.ts#L739-L1018) 使用 `switch` + 手写 `typeof` 校验，前后端通过字符串方法名和 `as` 断言对齐；WS 鉴权同时允许 URL query `?token=`（[server.ts](./packages/daemon/src/server.ts#L1033-L1037)），存在日志泄露 token 风险。
  - **缺少数据库版本迁移器**：[schema.ts](./packages/db/src/schema.ts#L4) 仅有 `SCHEMA_VERSION = 1` 写入，尚无版本升级框架。
  - **已引入未接线的依赖与字段**：[apps/desktop/package.json](./apps/desktop/package.json#L13) 已安装 `@dagrejs/dagre` 但未在画布提供“一键自动排版”；`WorkflowNodeSchema` 的 `simConfigPath`（`.simflow/sim.yaml`）尚未被执行器解析。
- **改造方案**：
  1. **模块化拆分**：
     - 前端 `GraphEditor.tsx` 拆为：`components/graph/NodePalette.tsx`、`EdgeInspector.tsx`、`PresetManager.tsx` 以及 `forms/AgentNodeForm.tsx`、`SimNodeForm.tsx`、`CheckNodeForm.tsx`、`ControlNodeForm.tsx`。
     - 后端 `server.ts` 拆为：`rpc-router.ts`、`watchdog-supervisor.ts`、`run-state-builder.ts`、`ws-transport.ts`；`store.ts` 按领域拆为 Repository 模块（Projects/Runs、Room/Turns、Executions/Decisions、SimIterations/Leases）。
  2. **端到端强类型 Zod RPC 契约**：
     - 在 `packages/protocol/src/rpc.ts` 集中定义所有 RPC method 的 `params` 与 `result` Zod Schema，自动推导服务端 `dispatch` 入参类型与前端 `bridge.rpc<M>(method, params)` 签名，消除重复校验和 `JSON.parse(...) as ...`。
     - 收敛 WS 鉴权仅接受 `Authorization: Bearer <token>` Header，移除 URL `?token=`。
  3. **SQLite 渐进式迁移框架**：
     - 实现 `migrations: Array<{ version: number; up(db): void }>`，在 `SimFlowStore` 启动检测到 `currentVersion < SCHEMA_VERSION` 时，先调用 `better-sqlite3` 的 `db.backup()` 备份到 `simflow.db.bak.v{N}`，再在事务中顺序执行迁移。
  4. **收尾遗留能力**：
     - 接入 `@dagrejs/dagre` 在画布工具栏增加“自动整理布局”按钮（对前向子图计算层次坐标并批量回写位置）。
     - 若短期不打算支持 `.simflow/sim.yaml`（`simConfigPath`），则明确标记为预留字段或从 UI/Schema 中收敛，保持文档与代码一致。
- **验收标准**：
  - 单个业务组件/服务文件控制在 400-500 行以内；全量 `pnpm typecheck && pnpm test` 通过。
  - 新增数据库迁移单测（验证从 v1 旧库无损平滑升级到 v2 且自动生成备份文件）。

---

## 3. 分阶段实施路线图

```mermaid
flowchart LR
    A["Phase A · 串行仿真的续跑、反馈与候选恢复"] --> B["Phase B · 审阅、实验台与工作流扩展"]
    B --> C["Phase C · 状态同步、资源回收与工程治理"]
```

### Phase A · 串行仿真的续跑、反馈与候选恢复

1. **OPT-05** 修复早停后同代续跑和历史窗口重复触发，统一指标方向，选出具体的最优仿真记录。
2. **OPT-01** 将触发反馈那次尝试的图片和 SQLite 生成的最近 8 轮趋势交给架构师。
3. **OPT-02（候选恢复）** 在实验台选中最优尝试，用其固定提交 SHA 创建独立候选工作树。

首批用第 4 节的串行场景验收。后续并发和模块拆分都复用这条回归用例。

### Phase B · 审阅、实验台与工作流扩展

- **OPT-02（累计 Diff 与安全合并）** 分别交付从 Run 起点审阅完整变更、对指定提交预检冲突并合并。
- **OPT-03、OPT-04** 先提供显式启用的角色只读隔离并处理工具审批接口，再依据实际读写权限支持单 Run 并发与 `control.join` 汇合。
- **OPT-05（错误指纹）、OPT-06** 持久化失败指纹，增强审查 JSON 容错、解耦私聊与画布编辑锁，并支持会话续接、暂停态参数编辑和单节点重试。
- **OPT-07、OPT-08** 降低 MuJoCo 关键帧渲染开销，完善物理指标，在实验台接入媒体预览、收敛曲线、日志和工具调用。
- **OPT-09（查询）、OPT-11（模块拆分）** 优化最新事件查询与索引。在首批用例覆盖的前提下，按功能边界逐个拆分大文件，每次拆分独立验证。

### Phase C · 状态同步、资源回收与工程治理

- **OPT-09（同步）、OPT-10** 完善增量同步、RAF 批处理、WS 退避重连与事件重放，异步导出快照，缓存 Conda/GL 探测结果，回收闲置工作树和工件。
- **OPT-11（契约与迁移）** 统一 Zod RPC 契约和数据库备份迁移机制，接入画布自动排版，落实或收敛 `simConfigPath`。前两阶段新增的持久化字段随各自功能交付兼容迁移。

---

## 4. 回归验证清单

### 首批端到端验收

| 操作 | 可观察的通过条件 |
|---|---|
| 用串行工作流运行到第 3 轮，令指标停滞并触发早停。重启 Daemon 后点击“继续”，模拟同一继续请求被重复提交。 | Run 保持原 `generation`。第 4 轮架构师仅执行一次，输入来自第 3 轮反馈边。 |
| 检查第 4 轮架构师的适配器输入，再让第 4 轮仿真指标明显改善。 | 实际收到的误差曲线、关键帧和趋势表能定位到第 3 轮的具体尝试及提交。工作流根据新结果推进，历史早停窗口不会再次将其暂停。 |
| 在同轮重试用例中，给两个不同提交写入不同指标，让较早那次成为最优，再在实验台创建最优候选分支。 | 展示的尝试号和 SHA 与 SQLite 胜出记录一致。新工作树的 HEAD 等于该 SHA，原工作树的未提交改动仍在。 |

### 分项回归

- **类型与既有回归**。各阶段运行 `pnpm typecheck && pnpm test && pnpm build`。
- **指标与视觉**。覆盖 `minimize`、`maximize`、旧代数据、同轮重试和缺图场景，核对候选排序、趋势标识和反馈图片的来源。
- **权限与媒体**。覆盖旧项目默认全权限、显式开启角色只读和媒体协议拒绝目录外路径的场景。
- **生命周期与恢复回归**：验证 Daemon 重启后的外部会话续接、WS 断线事件重放补齐、以及 Run 删除后 `git worktree list` 无残留条目。
