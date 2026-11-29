# SimFlow Studio — 具体工程实现方案与核心算法设计（Implementation Spec）

> **关联文档**：产品定位、交互规划与路线图见 [PROJECT_PLAN.md](PROJECT_PLAN.md)  
> **本文目标**：回答**“每一块功能具体用什么工具库、什么协议、什么数据结构和算法去实现”**，可直接作为 Phase 0–Phase 2 的编码蓝图。

---

## 目录

1. [精准技术栈与工具库选型清单](#1-精准技术栈与工具库选型清单)
2. [双厂商 CLI 协议接入与全量模型/思考强度发现](#2-双厂商-cli-协议接入与全量模型思考强度发现)
3. [多 Agent 权限硬边界与 Git Worktree 防冲突算法](#3-多-agent-权限硬边界与-git-worktree-防冲突算法)
4. [共享群聊共识与分层增量记忆同步算法](#4-共享群聊共识与分层增量记忆同步算法)
5. [ComfyUI 风格有环工作流图调度与防失控算法](#5-comfyui-风格有环工作流图调度与防失控算法)
6. [MuJoCo（Conda）仿真评测算法与视觉关键帧闭环](#6-mujococonda仿真评测算法与视觉关键帧闭环)
7. [前端交互性能、流式渲染与布局实现](#7-前端交互性能流式渲染与布局实现)
8. [本地持久化数据模型（SQLite WAL Schema）](#8-本地持久化数据模型sqlite-wal-schema)
9. [核心工程风险与容错设计清单](#9-核心工程风险与容错设计清单)
10. [分阶段验收用例](#10-分阶段验收用例)

---

## 1. 精准技术栈与工具库选型清单

全部基于当前 Linux 开发机已就绪的 **Node.js v22 + pnpm + Conda Python** 生态，前后端统一 TypeScript，做到零多余工具链负担：

| 子系统 | 选用工具 / 库 | 具体用途 | 选型原因与关键优势 |
|---|---|---|---|
| **桌面壳与构建** | `electron` + `electron-vite` + `pnpm workspace` | 跨进程桌面应用与 Monorepo 构建 | Linux 下 Chromium 渲染稳定无 WebKitGTK 坑；与 Codex/Antigravity/Emdash 同源 |
| **前端核心** | `react` (19) + `typescript` + `tailwindcss` + `radix-ui` / `shadcn/ui` + `lucide-react` | Codex 极简风格 UI 组件 | 高定制中性灰阶主题、无障碍弹层与极简表单控件 |
| **三栏/双窗可拖拽布局** | `react-resizable-panels` | 左\|中\|右垂直分界线 + 右侧上下水平分界线 | 支持比例与尺寸约束；应用保存布局，见 §7.1 |
| **节点工作流画布** | `@xyflow/react` (v12+) + `@dagrejs/dagre` | ComfyUI 风格无限画布（拖拽平移、缩放、拖节点、连线、自动排版） | 事实标准节点图库，支持高度自定义 React 卡片、自定义有环弧线 Edge 与端口类型校验 |
| **前端状态管理** | `zustand` + `immer` | 画布节点/边、聊天流、审批队列、模型列表状态 | 细粒度 selector 订阅，高频流式更新不会拖慢画布帧率 |
| **公式 / 代码 / Diff / 图表** | `react-markdown` + `remark-math` + `rehype-katex` + `shiki` + `@monaco-editor/react` + `echarts` | LaTeX 控制公式渲染、语法高亮、Codex 同款 Diff 对比、仿真误差曲线 | 科研数学公式和代码审查刚需，按 Tab 懒加载不占启动内存 |
| **本地守护进程通信** | `ws`（本地 WebSocket）+ `zod` | Electron 主进程 ↔ 本地编排 Daemon 全双工实时推流 | UI 刷新/热重载不中断后台 Agent 和 MuJoCo 仿真进程；`zod` 做协议强校验 |
| **Agent 协议客户端** | 自研轻量 JSON-RPC 2.0 Client（Codex）+ `@agentclientprotocol/sdk`（AGY） | 对接 `codex app-server` 与 `agy acp` | 原生结构化事件流，直接复用本地订阅、沙箱与工具循环 |
| **Git 与权限安全** | `simple-git` + `picomatch` + `chokidar` | Worktree 隔离/快照/Diff、路径白名单通配符拦截、工件目录监听 | Git 管理快照，通配符匹配策略，文件监听用于展示变更；实际写权限由 §3 的执行环境落实 |
| **表达式安全求值** | `jsep`（轻量表达式 AST 解析器） | 评测 `LoopGate` 收敛条件与条件连线（如 `report.metrics.traj_rmse_m < 0.015`） | 绝不使用不安全的 `eval()` / `new Function()` |
| **本地存储** | `better-sqlite3`（WAL 模式）+ `drizzle-orm` | 持久化项目、Run、群聊记录、Turn、仿真指标与历史对比 | Daemon 串行提交短写事务，读取历史时可与写入并行；在线备份使用 SQLite backup API |
| **可选辅助终端** | `node-pty` + `@xterm/xterm` | 仅作逃生舱（用于 CLI 登录调试或进 Conda 敲命令） | 主数据流完全走 JSON-RPC，不靠终端抓屏 |
| **MuJoCo 评测脚手架** | `mujoco` (>=3.0) + `numpy` + `scipy` + `matplotlib` + `imageio[ffmpeg]` | 在用户 Conda 环境中运行物理仿真、算控制指标、EGL/OSMesa 离屏渲染视频与关键帧 | 官方原生 Python 绑定，无需过时 `mujoco-py` |

---

## 2. 双厂商 CLI 协议接入与全量模型/思考强度发现

核心思想：**把 `codex` 和 `agy` 两个 CLI 当作本地 JSON-RPC 微服务守护进程来托管**，统一抽象出 `AgentRuntimeAdapter` 接口。

### 2.1 统一适配器接口定义

```typescript
export interface ModelDescriptor {
  id: string;                  // 如 "gpt-6.2-astra-max" 或 AGY 返回的模型 ID
  displayName: string;         // 人类可读名称
  provider: "codex" | "agy";
  supportedEfforts: ReasoningEffort[]; // 动态发现的全部档位
  defaultEffort?: ReasoningEffort;
  supportsVision: boolean;     // 是否支持直接接收 MuJoCo 关键帧图片
}

export type ReasoningEffort = string; // 保留供应商原始值，发送前用当前模型返回的选项校验

export interface AgentRuntimeAdapter {
  readonly runtime: "codex" | "agy";
  start(): Promise<void>;
  stop(): Promise<void>;
  listModels(): Promise<ModelDescriptor[]>;          // 动态拉取全部模型+思考强度
  createSession(opts: SessionCreateOpts): Promise<string>;
  resumeSession(sessionId: string, opts: SessionResumeOpts): Promise<void>;
  updateSessionModel(sessionId: string, model: string, effort?: ReasoningEffort): Promise<void>;
  sendTurn(sessionId: string, input: TurnInput): Promise<string>; // 返回 turnId
  cancelTurn(sessionId: string, turnId: string): Promise<void>;
  respondApproval(approvalId: string, decision: ApprovalDecision): Promise<void>;
  onEvent(listener: (ev: UnifiedAgentEvent) => void): () => void;
}
```

### 2.2 底层 JSON-RPC 2.0 通信与断线自愈算法

两个 CLI 均采用 **NDJSON（Newline-Delimited JSON）over `stdio`** 通信，必须妥善处理 TCP/Pipe 拆包、粘包、UTF-8 多字节截断与进程崩溃：

1. **流式拆帧算法（Line-Buffered NDJSON Framer）**：
   - 使用 Node.js `StringDecoder('utf8')` 解码 `stdout` 字节流（避免中文 UTF-8 跨 chunk 被劈成乱码）。
   - 维护一个行缓冲字符串 `buffer`，按 `\n` 切分；诊断使用 stderr；若 stdout 出现畸形帧或未完成行超过大小上限，保留截短诊断并进入协议错误恢复，每条完整 JSON 行按字段分流：
     - 有 `id` 且有 `result`/`error` → 命中 `pendingRequests.get(id)`（客户端发起请求的响应）；
     - 有 `id` 且有 `method` → **服务端反向发起的请求**，由适配器按原生方法与对应 schema 路由；需要审批的请求交给 `PolicyEngine`，用该连接要求的响应信封答复；
     - 无 `id` 且有 `method` → 服务端异步流式推送通知（thinking/text delta、工具进度、diff）。
2. **进程守护与状态恢复（Watchdog）**：
   - 区分主动停止、鉴权失败、协议不兼容与意外退出。仅对意外退出做有限退避重启。每次连接分配新 `connectionEpoch`，旧连接的待决请求和审批全部失效；UI 重连到仍在运行的 Daemon 时则恢复原审批。
   - 重新握手后，Codex 按已存 thread ID 恢复；ACP 仅在声明 `loadSession` 时加载原会话。原会话不可用时，以最近共识、已确认里程碑和工件重建会话。外部 Turn 或写文件操作结果不明时先核对会话历史、Git 和工件，再决定是否重试，避免执行两次。

### 2.3 Codex 接入细节（`codex app-server`）

本次核对的本地版本为 `codex-cli 0.172.0`。已用 `codex app-server generate-json-schema --out <dir>` 导出本机稳定协议，核对了下列方法与字段。账号实际返回哪些模型、是否可完成 Turn，留到 Phase 0 用真实会话验收。

1. 以 stdio 启动，每次建立连接先发 `initialize`，收到响应再发 `initialized`。
2. 用 `model/list` 读取 `data`，携带 `nextCursor` 翻页至空；完整目录可请求 `includeHidden` 并保留隐藏标志。选择器按返回的 `model`、`supportedReasoningEfforts`、`defaultReasoningEffort` 和 `inputModalities` 展示。本地 profile 作为用户配置单列，账号可用性需单独验证。
3. `thread/start` 绑定工作树并保存响应中的 thread ID。`turn/start` 携带本轮模型、可选 effort 和输入。订阅 `turn/diff/updated` 用于实时预览；交给审查节点的最终 Diff 以两次 Git 快照为准。运行中切换配置在 UI 显示“下一轮生效”，在下一个 Turn 启动时记录实际设置。

协议参考：[Codex App Server](https://developers.openai.com/codex/app-server/)。

### 2.4 AGY 接入细节（`agy acp` 与 print 模式）

本机 `agy 1.5.17` 的帮助列出了 `models`、`acp --process-per-session --sandbox`，以及 print 模式的 `--json-schema` 和五档 `--effort`。这些是 CLI 入口；每个 ACP 会话实际暴露的配置单独探测。

- **长会话**使用 ACP SDK 完成初始化，记录协议版本、`loadSession` 和图片输入能力。Neon 与 Carbon 各持独立 session ID。根据实际返回的 `configOptions` 渲染模型和强度选择器；选项变化后重新取其完整集合。仅对已声明选项调用 `session/set_config_option`。仅 CLI 可设置的选项注明生效入口；变更失败时保留上次成功值。独立 worker 仍需遵守 §3 的文件权限与写锁。
- **结构化短任务**使用 `agy -p --input-format stream-json --output-format stream-json --json-schema <file>`。这条 NDJSON 流按 print 事件解析，只有最终结果按业务 schema 校验。审查结果缺字段、缺最终帧或进程异常退出时，保留诊断并暂停该节点。
- **能力目录**以当前会话、模型及 CLI 版本为键。五个 CLI 参数值为 `low / medium / high / xhigh / max`。模型、协议或账号变化时重新发现；协议未声明的值留作待验证。图像能力缺失时仍可交接指标、时间戳和本地工件引用。

协议参考：[ACP 初始化](https://agentclientprotocol.com/protocol/initialization) · [会话配置](https://agentclientprotocol.com/protocol/session-config-options)。

---

## 3. 多 Agent 权限硬边界与 Git Worktree 防冲突算法

这是让“GPT 做架构、Gemini 做开发与审查”**真正不越权、不打架**的核心防线。

### 3.1 路径白名单与命令拦截算法（Policy Engine）

对经 Daemon 代理的文件、终端与审批请求使用 `evaluateToolPolicy`。CLI 自行执行的工具可能不产生可拦截的审批事件。启动节点前须验证执行环境实际授予的目录读写权限：架构师仅写方案目录，审查者只读，开发者仅在持锁期间写工作树。在 Linux 无 root 环境下，**优先采用物理只读落位**：架构师（Codex）直接以只读沙箱运行并输出结构化方案正文，由 Daemon 校验后原子落盘至 `.simflow/runs/<id>/specs/spec_v{k}.md`；审查者（Carbon）启用 `--sandbox` + `plan` 模式，若某版本 CLI 无法保证物理只读则挂载由冻结 `commit_sha` 导出的只读快照目录（`chmod -R a-w`）。在界面列明该节点可用操作。文件监听只用于发现和展示变更。

```text
算法：evaluateToolPolicy(node, call, ctx)
─────────────────────────────────────────────────────────────
1. 路径规范化（防软链与 ../ 逃逸）：
   realTarget = resolveSymlinkSafe(ctx.worktreeRoot, call.targetPath)
   若 realTarget 不在 ctx.worktreeRoot 且不在 ctx.runArtifactsDir：
     → 拒绝当前请求；新增授权目录属于显式配置变更，另行生效

2. 按节点角色硬边界裁决：
   CASE node.role == "architect" (Codex):
     • 只读工具 (read_file / grep / list_dir / git status / git diff):
         → AUTO_ALLOW
     • 写文件工具:
         若 realTarget 匹配 node.writeScope (默认 ".simflow/runs/<runId>/specs/**"):
           → AUTO_ALLOW
         否则 (试图直接改项目 .py / .cpp / .xml 源码):
           → AUTO_DENY_WITH_FEEDBACK(
               "架构师节点对业务源码为只读。请将修改方案与接口定义写入 specs/spec_v{k}.md，由 AGY Neon 实现。"
             )
     • 终端命令:
         若由 Daemon 调用预定义只读操作，且参数与路径已验证: → AUTO_ALLOW
         否则: → 仅可在本角色的文件系统权限内 ASK_HUMAN

   CASE node.role == "lead_dev" (AGY Neon):
     • 必须先校验 ctx.worktreeLock.ownerExecutionId == ctx.executionId 且租约代号有效，否则挂起等待锁释放；
     • 写入 ctx.worktreeRoot 内文件: 按节点策略 AUTO_ALLOW 或 ASK_HUMAN；
     • 运行测试/编译/MuJoCo 命令: 命中项目信任白名单自动放行，其余走 ASK_HUMAN。

   CASE node.role == "reviewer" (AGY Carbon):
     • 审查模式 (mode == "plan"): 任何写文件/修改类命令 → AUTO_DENY_WITH_FEEDBACK；
     • 重构模式 (mode == "refactor"): 仅在成功获取 worktreeLock 后放行写入。
```

### 3.2 Git Worktree 隔离、写锁租约与检查点回滚算法

1. **独立工作树与工件目录**。从选定基线 SHA 创建 `simflow/run-<id>` 分支。工作树默认放在项目目录外的应用数据目录，Run 工件保存在项目的 `.simflow/runs/<id>/`，由 Daemon 解析逻辑路径。导入未提交改动时先预览 tracked patch 和勾选的未跟踪文件，保存基线快照后再运行。产物、缓存及凭据不随导入自动暂存。
2. **写锁贯穿整个修改操作**。以工作树为唯一键在 SQLite 事务中领取租约，记录执行实例、递增代号和到期时间，定期续约。每次发布快照都检查代号。租约过期或取消时先停止旧写进程、确认退出并检查工作树，随后才可转交；无法确认时将该 Run 暂停。审查与仿真读取同一个冻结的 SHA，防止测到下一轮的修改。
3. **提交和回退**。按变更清单暂存源码（含删除），排除运行工件；空 Diff 复用基线 SHA。提交完成后记录父 SHA、结果 SHA 和执行实例，再释放写锁。若 Git 已提交而数据库尚未更新，按 Run 分支和执行标识核对既有提交。恢复历史最佳轮次时，从该 SHA 创建新的候选分支或工作树；原实验、未提交文件和历史结果仍可查看。合并回目标分支前展示实际差异并由用户确认。

---

## 4. 共享群聊共识与分层增量记忆同步算法

解决“怎么让 OpenAI 和 Google 两家模型共享同一段群聊记忆，同时又不把上下文撑爆”。

### 4.1 增量游标同步算法（Append-Only Log + Per-Node Sync Cursor）

每个 Run 在 SQLite 的 `room_messages` 内按事务分配递增的 `seq`；`room_transcript.jsonl` 是可重建的有序导出。每条记录保存发送者、`target`、正文与工件引用。群聊中的 @ 指定本次回应者，群聊内容按项目约定对参与者可见；私窗的正文和工具日志只存对应会话，向群聊发布里程碑时才生成共享消息。

1. 启动 Turn 前读取本会话已确认的水位 `a` 和群聊当前最大序号 `b`。将 `(a,b]` 的群聊增量、不可变的共识版本、工件及本地 Turn ID 一并持久化，再提交。期间新到的 `seq > b` 留待下次。
2. 收到可关联的接收确认或完成事件后，在同一事务绑定外部 Turn 并推进水位至 `b`。若只有完成事件能确认接收，等待完成即可。提交失败保留原水位；回执丢失则对账，不能确认时标注中断，避免自动重复执行带写操作的 Turn。新建外部会话时重新建立摘要和水位。
3. 每个外部会话同时只提交一个 Turn。群聊在线可见性由 UI 订阅实现；模型在其 Turn 边界读取增量。私窗输入进入同一会话队列，UI 显示当前执行与排队状态。

### 4.2 群聊多视角澄清算法（两段互补提问，拒绝重复啰嗦）

当你在群聊输入一个新想法（`@All`）时，如果让 Codex 和 Neon 完全盲目并发提问，很容易问出重复问题。我们采用 **“领域切分 + 可选错峰去重”** 算法：

1. **职责正交的系统约束**：
   - Codex 澄清 Prompt 仅聚焦：**数学模型、控制算法选择、稳定性/收敛指标、多机同步与通信拓扑**，最多提 2–3 个高价值问题；
   - AGY Neon 澄清 Prompt 仅聚焦：**MuJoCo 场景/MJCF 模型现状、Conda/Python/C++/ROS2/ESP32 工程接口、采样周期与延迟仿真、验收脚本入口**，最多提 2–3 个工程问题；
   - AGY Carbon 在澄清阶段默认静默（仅在被 `@Carbon` 显式点名或用户开启时介入），避免 3 个模型同时发问把界面刷满。
2. **错峰去重策略（默认开启，可切全并发）**：
   - Codex 优先流式输出澄清问题；Codex 的问题写入群聊后，按 §4.1 向 Neon 投递对应增量，要求 Neon **只补充 Codex 没覆盖到的工程细节**；若无需补充则直接回复“工程侧无额外疑问”。
3. **共识结晶与一键启动**：
   - 你在群聊回复后，系统自动汇总（或由低成本快速模型/Codex 整理）一份结构化的 `consensus.md`（包含目标、硬约束、选定算法、量化验收指标），按版本保留为 `consensus/vNN.md`，并记录截止消息序号；当前版展示在群聊底部。你点击 **`▶ 启动工作流`** 后，画布引擎正式接管执行！
4. **运行中途在群聊提新想法（Mid-Run Steering）**：
   - 若工作流运行期间你在群聊发新消息，引擎标记 `consensusDirty = true` 并弹出极简两选一：
     - **`立即暂停并重规划`**：先以事务停止派发并提升 Run 执行代号，取消当前执行、核对部分写入后，把你的新想法通过增量游标同步给 Codex 重新修订 `spec`；
     - **`挂入下一轮生效`**：不打断当前正在跑的仿真，等本轮出结果后连同误差报告一起交给 Codex。界面立即展示这条消息，并标记“下一轮生效”；当前轮投递上限取首条待生效需求的前一个序号，水位也只推进至该处；激活新共识后顺序补送其余消息。节点完成状态与工件通过工作流独立传递。

---

## 5. ComfyUI 风格有环工作流图调度与防失控算法

传统的 DAG 拓扑排序（如 Kahn 算法）**无法处理反馈闭环**（`MuJoCo → Codex` 和 `Carbon → Neon` 都是环）。因此编排引擎实现为 **基于有向令牌（Token-Passing）的有环事件驱动状态机**。

### 5.1 边分类与安全条件求值

每条边 `Edge` 具有严格类型与语义属性：
- `sourcePortType === targetPortType`（前端连线时即做颜色与类型强校验，防止把 `sim_report` 误接到需要 `worktree` 的端口）；
- `kind: "forward" | "review_retry" | "iteration_feedback"` 决定调度语义；`isFeedbackEdge` 仅用于画布样式。读取旧模板时，以节点类型与明确的回边配置迁移；无法判定的环在启动前标出。移除两类受限回边后，剩余图必须无环；
- `condition?: string`（例如 `"review.approved == false"` 或 `"report.metrics.traj_rmse_m < 0.015 && report.exploded == false"`），后端通过 **`jsep`** 解析成抽象语法树（AST）后在受限的白名单求值器中计算布尔值（仅支持比较、逻辑运算、属性读取和基础数学函数，**完全禁止任意代码执行**）；
- `breakpoint: boolean`（人工卡点开关，可随时在画布边上右键切换）。

### 5.2 有环图核心调度算法（伪代码）

```text
启动前校验端口类型、入口、必需输入、条件和回边限额。
默认仿真轮次从 1 开始；同轮最多允许 2 次审查返工，主反馈默认最多 5 轮，两者分别配置。
把用户启动时的图与共识版本固定到 Run，为入口创建第一个待执行实例。

每次从 SQLite 领取一个 ready 实例（Run、节点、仿真轮次、审查尝试、执行代号）：
  从该实例绑定的输入信封执行节点；持锁写入按 §3.2 处理。
  等待人工审批或断点时，保存等待位置、输入版本和具体请求，再让出调度器。
  执行失败时先记录错误指纹：可修复的仿真失败生成诊断，交给主反馈分支；
    不可恢复的错误停止该 Run；重复指纹或用尽配置的重试预算则暂停。
  成功产生的工件先写临时文件，校验后原子改名。事务检查本实例仍有效，
    同时发布结果、消费输入、记录事件、创建下游待执行实例；重复回执复用既有记录。

  Carbon 要求修改 → review_retry：仅增加本轮审查尝试；超限则暂停。
  Carbon 批准 → forward：当前冻结的代码快照进入 MuJoCo。
  MuJoCo 结束 → 校验报告，交给 LoopGate。仅物理有效、指标齐全的候选可更新历史最优。
  LoopGate 达标 → 进入人工 Diff 审查；用户确认后才允许合并。
  LoopGate 未达标且达到轮次上限 → 结束为 exhausted，保留最佳可用候选和失败原因。
  LoopGate 未达标且仍有预算 → 检查停滞条件，经 iteration_feedback 开启下一轮，
    清零审查尝试，携带对应报告交回架构师。
```

旧模板里已有的评测表达式先迁移已知字段（如 `metrics.exploded` → `report.exploded`）。缺字段、单位不明或未知 AST 节点均提示修正，避免比较时把空值当成零。

**分支与恢复。** 输入按本次激活绑定，不能复用旧轮次遗留的端口值。互斥的“首次进入／审查打回／仿真反馈”入口择一触发；显式汇合节点才等待同一批次的全部必需输入。任务键由发出端实例、边和目标激活批次确定；汇合节点按批次归并。断点等待按该次边投递的唯一键保存；重复点击放行只消费一次。暂停阻止新派发，急停取消在途执行；取消和重规划提升执行代号，迟到回执只作历史记录。重启从持久化的待办和等待记录恢复，处于执行中的外部操作先对账。

### 5.3 三重防失控熔断算法细节

1. **错误指纹去重熔断（Error Signature Stagnation）**：
   - 将 Python/C++/MuJoCo 的 `stderr` 剥离时间戳、内存地址、绝对路径和临时行号，提取异常类型 + 顶部 3 帧调用栈做 SHA-256 哈希；若连续 2 轮产出完全相同指纹，说明 Agent 陷入修不好同一 Bug 的死循环，立刻暂停并高亮报错。
2. **指标早停（Patience-based Early Stopping）**：
   - 追踪用户在节点配置的主优化指标（如 `traj_rmse_m`）。计算相对改善率 `(prev - curr) / max(prev, 1e-9)`；连续 `patience=2` 轮改善 `< 2%` 或指标发散恶化超过 `50%` 时暂停，并标出 `Best Iteration`。
3. **进程树级 Kill Switch**：
   - 每个独占仿真任务在 Linux 下拥有独立进程组。急停先阻止派发，取消本 Run 的 Agent Turn，并终止所属仿真进程组；宽限期后检查仍存活的任务，必要时强制终止并回收。共享 ACP / Codex 服务按会话取消，验证其他 Run 仍能执行。

---

## 6. MuJoCo（Conda）仿真评测算法与视觉关键帧闭环

### 6.1 Conda 环境自动发现与执行策略

- **环境扫描**：Daemon 启动时执行 `conda info --envs --json`（如 `conda` 不在非交互 shell PATH 中，自动探测 `~/miniconda3/bin/conda`、`~/anaconda3/bin/conda`、`~/mambaforge/bin/conda`、`~/.conda/environments.txt`），在前端项目设置和 `MuJoCo` 节点下拉中直接列出所有本地 Conda 环境。
- **无头渲染自动探测**：运行仿真前检测本机 GPU/EGL 可用性，用选定环境的新进程实际渲染一帧，依次验证 EGL 和 OSMesa。两者均不可用时，允许无需像素输入的任务继续测量数值指标，视频状态显示“渲染不可用”；依赖图像观测的任务记录环境错误。
- **双查看模式**：
  - **自动闭环时**：纯无头离屏跑完仿真并导出 `rollout.mp4` + 关键帧 PNG，不弹窗口抢你焦点；
  - **人工想看 3D 交互时**：点前端 `[打开本地 3D Viewer]` 按钮，后台拉起 `conda run -n <env> python -m mujoco.viewer --mjcf <scene.xml>`（或项目自带的 interactive 脚本）。

### 6.2 标准化物理与控制评测算法（`simflow_mujoco` 脚手架）

在 `templates/mujoco_harness/simflow_eval.py` 中提供开箱即用的轻量评测库，在每个 `mj_step` 采样并自动计算以下 4 类硬指标：

1. **物理正确性与数值健康检测（Physics Sanity）**：
   - **发散检测**：每步检查 `np.all(np.isfinite(data.qpos))`、`qvel`、`qacc`、`qfrc_actuator`，一旦出现 `NaN/Inf` 立刻截断并记录发生时刻 `t_explode` 与前 5 帧快照；同时检查步进前后数值警告计数（BADQPOS/BADQVEL/BADQACC）和仿真时钟连续性，避免引擎复位后有限的数值掩盖异常；
   - **穿模/异常接触检测**：仅遍历有效接触，按物体对过滤预期的轮地接触。最大穿透定义为所有纳入接触的 `max(0, -dist)` 最大值，无接触记 0；另记接触力峰值；
   - **能量突增检测**：启用 `mjENBL_ENERGY`，监测总机械能 `data.energy[0] + data.energy[1]` 是否出现非物理级跳变。
2. **轨迹跟踪与多机协同指标（Trajectory & Multi-Robot Sync）**：
   - **轨迹误差 RMSE**：$\text{RMSE} = \sqrt{\frac{1}{NT}\sum_{t=1}^{T}\sum_{i=1}^{N} \|p_i(t) - p_i^{\text{ref}}(t)\|_2^2}$
   - **多机同步误差**：计算相邻机器人跟踪误差差的范数（如编队拉普拉斯一致性误差 $\|L \cdot e(t)\|_2$ 或相位同步误差）；
   - **避障安全裕度**：记录全程所有机器人两两中心距的最小值 $\min_{t, i \neq j} \|p_i(t) - p_j(t)\|_2 - d_{\text{safe}}$，若为负则记安全间距违规；实际碰撞另按配置的几何体对与接触记录判定。
3. **控制稳定性与硬件可移植性指标（Control & ESP32 Readiness）**：
   - **超调量与调节时间**：对阶跃按阶跃幅度定义 2% 误差带，记录进入后保持至观测结束的首个时刻；未进入或剩余观察窗不足则记未确认。连续轨迹跟踪使用项目规定的绝对误差带和驻留时间；
   - **滑模抖振指数（Chattering Index）**：计算控制量一阶差分均值 $\frac{1}{T-1}\sum_t \|u(t) - u(t-1)\|_1$，与控制周期、控制量单位一起记录；该量仅在相同采样条件下直接比较；
   - **离散周期与通信延迟模拟**：可选内置环形缓冲队列（Ring Buffer），按 50Hz（20ms）采样并模拟 1~2 帧无线通信延迟，让仿真提前暴露 ESP32 移植问题。
4. **仿真性能**：记录 `wall_time_sec` 与实时倍率 `RTF = sim_duration / wall_time`。

**评测契约与复现。** 每个结果绑定冻结的 commit、共识与配置版本、MJCF 及其引用资源摘要、环境与 MuJoCo 版本、初始状态或 seed、物理步长、控制周期和仿真时长。同组候选复用场景、扰动与 seed 集；更换验收阈值或评测条件时开启新的对比组。多 seed 验收在运行前确定汇总规则；保留每个 seed 的结果，物理失败不能被平均值覆盖。

Runner 进程退出码、报告完整性与控制验收分别记录。表达式根对象统一为 `report`：数值取 `report.metrics.traj_rmse_m`，发散标志取 `report.exploded`。超时、报告截断、缺必需字段、非有限指标及单位不符分别记录诊断，禁止放行合并。已知发散按失败记录；不可计算的指标写 `null`。门控和最优排名使用原始精度，UI 可四舍五入。例如目标为严格小于 0.015 m 时，0.0184 m 为未达标，即使稳定性检查已通过。

### 6.3 高信息密度关键帧提取算法（给 Codex 视觉诊断）

不把几百帧视频全塞给大模型，而是按**误差信号峰值自动抽 4 张最有诊断价值的 PNG**：
1. **`t_init`（t = 0s）**：确认初始构型与场景加载无误；
2. **`t_peak_error`（$\arg\max_t \|e(t)\|$）**：误差最大的拐点时刻（例如急转弯丢同步瞬间）；
3. **`t_min_dist` 或 `t_anomaly`**：最接近碰撞或物理发散前 5 步的现场截图；
4. **`t_final`（结束时刻）**：确认稳态最终构型。

同时用 `matplotlib` 生成一张紧凑的双子图 **`plots/eval_summary.png`**（上图：轨迹与同步误差随时间变化 + 阈值虚线；下图：控制输入与抖振曲线）。下一轮迭代时，将 **`summary_history.json`（历次迭代对比表）+ `eval_summary.png` + 异常关键帧** 打包回传给 Codex（GPT-6.2 Astra Max），让架构师真正“既看数据、又看曲线、又看物理画面”做下一轮数学修正！

---

## 7. 前端交互性能、流式渲染与布局实现

### 7.1 三栏 + 双窗拖拽布局实现

按锁定依赖的 `Group / Panel / Separator` 接口编写，百分比显式带单位。以稳定的面板 ID 保存各视图的布局；启动时读出 `savedLayout`，拖拽结束后写回。右侧双窗再嵌套垂直 Group。组件接口见 [react-resizable-panels](https://github.com/bvaughn/react-resizable-panels)。

```tsx
<Group orientation="horizontal" defaultLayout={savedLayout} onLayoutChanged={saveLayout}>
  <Panel id="sidebar" defaultSize="16%" minSize="12%" maxSize="26%" collapsible>
    <LeftSidebar />
  </Panel>
  <Separator className="splitter-v" />
  <Panel id="workspace" defaultSize="42%" minSize="24%">
    <CenterWorkspace />
  </Panel>
  <Separator className="splitter-v" />
  <Panel id="chat" defaultSize="42%" minSize="26%">
    <RightChatDock />
  </Panel>
</Group>
```

桌面主进程用受限 preload IPC 转发 Run 级命令并校验调用来源和参数；仅主进程连接认证的本机 Daemon，凭据留在主进程。见 [Electron IPC 安全说明](https://www.electronjs.org/docs/latest/tutorial/security)。

默认右栏打开共享群聊，可切任意两个会话分屏或单窗专注。每个会话的草稿、未读数和审批归属独立；隐藏右栏后，待审批节点仍可从画布定位。跨视图共用同一节点、模型及审批状态。画布连线标签取自实际交接端口：架构→开发显示 `spec.md`，开发→审查显示 Diff，仿真→门控显示 `metrics.json`。工作流页保持留白，视频与曲线从 MuJoCo 标签页打开。

### 7.2 高频流式 Token 防卡顿算法（RAF 批处理缓冲）

当 Codex 和 AGY 在双窗分屏下同时高速流式输出时，如果每收到 1 个 JSON-RPC delta 就触发一次 React `setState`，会导致 Markdown + KaTeX 重排掉帧，拖动画布也会卡顿。

**解决算法**：
1. 渲染层收到的 `text_delta` / `thinking_delta` 先追加进按会话、Turn、消息项和通道分开的文本片段缓冲（区分正文与协议实际提供的推理摘要）；
2. 启动一个单例 `requestAnimationFrame` 调度器，每帧（约 16ms / 60fps，最多合并为每 33ms 刷新一次聊天文本）批量 flush 到 Zustand store；
3. **流式 KaTeX 容错**：解析进行中的 Markdown 时，只对已闭合的段落和已闭合的 `$$...$$` 块启用 KaTeX 渲染，当前正在打字的最后一段未闭合公式先以等宽字体平滑显示，闭合瞬间无闪烁替换为精美数学公式；
4. **画布渲染隔离**：`@xyflow/react` 的节点状态只订阅 `{ status, model, effort, shortSummary }` 四个轻量字段，**完全不订阅聊天文本流**，在双窗同时流式输出时测量画布帧耗时与聊天积压；Turn 结束时主动刷新尾段。

### 7.3 自定义画布节点与有环弧线排布

- 使用 `@xyflow/react` v12，节点位置与缩放视口持久化在 `.simflow/runs/<id>/workflow.json`；
- 首次加载支持 `@dagrejs/dagre` 自动垂直分层排布（与你架构图一致：上 Codex → 中左 Neon / 中右 Carbon → 下 MuJoCo），用户手动拖动节点后保留自定义坐标；
- **反馈回边专属 Custom Edge**：检测 `data.isFeedbackEdge === true` 时，自动计算一条绕开节点主体的左侧大弧度三次贝塞尔曲线（Cubic Bezier），避免连线横穿卡片遮挡文字，并在中点渲染可点击的 `↻ 误差回流` 徽章。

---

## 8. 本地持久化数据模型（SQLite WAL Schema）

存储于 `~/.simflow/simflow.db`（全局索引）与各项目 `.simflow/runs/<run_id>/`（工件文件）：

```sql
-- 1. 注册项目（绑定本地 Git 仓库与默认 Conda 环境）
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo_path TEXT NOT NULL UNIQUE,
  conda_env TEXT,
  default_sim_config TEXT,
  created_at INTEGER NOT NULL
);

-- 2. 协作流程运行记录（等价于 Codex 的 Thread）
CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL,          -- aligning | running | paused | awaiting_merge | completed | exhausted | failed | cancelled
  worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  workflow_json TEXT NOT NULL,   -- 完整节点坐标、模型/Effort配置、连线与断点
  current_iteration INTEGER DEFAULT 0,  -- 对齐阶段为 0，首轮领取任务时置 1
  max_iterations INTEGER DEFAULT 5,
  best_iteration INTEGER,
  generation INTEGER NOT NULL DEFAULT 1,
  consensus_version INTEGER NOT NULL DEFAULT 0,
  consensus_md_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 3. 每个 Run 内各 Agent 节点的会话绑定与同步游标
CREATE TABLE node_sessions (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  node_id TEXT NOT NULL,
  runtime TEXT NOT NULL,         -- codex | agy
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  external_session_id TEXT,      -- codex threadId 或 agy conversationId
  last_synced_room_seq INTEGER DEFAULT 0,
  PRIMARY KEY (run_id, node_id)
);

-- 4. 共享群聊记录（单调递增 seq 支撑增量游标同步）
CREATE TABLE room_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  seq INTEGER NOT NULL,
  sender TEXT NOT NULL,          -- user | codex | neon | carbon | system
  target TEXT NOT NULL,          -- all | codex | neon | carbon
  kind TEXT NOT NULL,            -- chat | clarification_q | consensus | milestone | sim_summary
  content TEXT NOT NULL,
  attachments_json TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, seq)
);

-- 5. 各节点私有 Turn 历史（用于重启恢复右侧独立小窗对话）
CREATE TABLE agent_turns (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  execution_id TEXT,              -- 关联 node_executions.id；群聊/私窗人工对话为 NULL
  generation INTEGER NOT NULL DEFAULT 1,
  iteration INTEGER NOT NULL,
  external_turn_id TEXT,
  room_seq_from INTEGER,
  room_seq_to INTEGER,
  consensus_version INTEGER,
  prompt_ref TEXT,                -- 可重建完整投递内容的不可变工件引用
  prompt_summary TEXT,
  reasoning_summary TEXT,          -- 仅保存协议公开提供的摘要
  response_text TEXT,
  tool_calls_json TEXT,
  diff_patch TEXT,
  commit_sha TEXT,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  FOREIGN KEY (run_id, node_id) REFERENCES node_sessions(run_id, node_id)
);

-- 6. MuJoCo 仿真各轮量化评测指标（支撑跨轮折线对比、重规划多代与可复现重复运行）
CREATE TABLE sim_iterations (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  execution_id TEXT,              -- 关联 node_executions.id（可为 NULL 兼容手动触发）
  generation INTEGER NOT NULL DEFAULT 1,
  iteration INTEGER NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  commit_sha TEXT NOT NULL,
  manifest_json TEXT NOT NULL,   -- 配置、资源、环境、seed 与汇总口径
  runner_status TEXT NOT NULL,   -- completed/timeout/error
  report_status TEXT NOT NULL,   -- valid/invalid/missing
  passed INTEGER,                -- 0/1；缺报告时 NULL
  exploded INTEGER,              -- 0/1；无法判断时 NULL
  primary_metric_name TEXT,
  primary_metric_value REAL,
  metrics_json TEXT,             -- 缺失或无效时用 diagnostics 记录原因
  video_path TEXT,
  plots_json TEXT,
  keyframes_json TEXT,
  diagnostics TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, generation, iteration, attempt)
);
```

### 8.1 恢复所需的执行记录

以下 SQL 与上面的表一起初始化。由 Daemon 统一写入，每个连接启用外键，数据库启用 WAL。UI 重连携带最后确认的事件序号；按序补发并去重。流式正文可批量写，状态变化和审批决定须先持久化再通知 UI。

```sql
CREATE TABLE node_executions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  activation_key TEXT NOT NULL,  -- 同一派发去重；汇合节点按批次合并
  node_id TEXT NOT NULL,
  iteration INTEGER NOT NULL,
  review_attempt INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL,           -- ready/running/waiting/done/failed/cancelled/interrupted
  input_json TEXT NOT NULL,      -- 信封引用、输入版本和共识版本
  result_json TEXT,
  UNIQUE (run_id, activation_key)
);

CREATE TABLE run_events (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE pending_decisions (
  id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES node_executions(id),
  kind TEXT NOT NULL,            -- 边断点或外部工具审批
  request_key TEXT NOT NULL,     -- 边投递键，或适配器实例 + 连接代号 + RPC 请求 ID
  payload_json TEXT NOT NULL,
  state TEXT NOT NULL,           -- pending/decided/delivered/expired
  decision_json TEXT,
  UNIQUE (execution_id, request_key)
);

CREATE TABLE worktree_leases (
  worktree_path TEXT PRIMARY KEY,
  owner_execution_id TEXT REFERENCES node_executions(id),
  fencing_token INTEGER NOT NULL,
  expires_at INTEGER
);
```

写锁释放时清空持有者并保留代号。审批以条件更新 `WHERE state = 'pending'` 决定唯一胜者；外部回复丢失先核对原连接，已失效的请求不可在新连接上重发。数据库与 Git 或工件文件无法共同提交事务：发布前校验工件并算摘要，恢复时核对记录与文件。升级时按 schema 版本迁移，先保留备份，补表、回填可确定字段；无法回填的旧字段允许为空，旧 Run 缺复现信息时标注“历史条件不完整”。

---

## 9. 核心工程风险与容错设计清单

| 风险场景 | 可能现象 | 工程应对方案 |
|---|---|---|
| **CLI 升级导致协议字段微调** | `codex app-server` 或 `agy acp` 升级后某些通知字段名变动 | 所有外部 JSON-RPC 消息只在 `packages/adapters/*` 内部用 `zod` 宽松解析（`.passthrough()`）并映射为稳定的 `UnifiedAgentEvent`，保留兼容字段；关键终态、权限或模型字段失配时标出版本与不兼容操作。 |
| **用户未登录或 Token 过期** | 启动节点时报认证错误 | 启动健康检查探针自动识别未登录态，前端左下角弹出引导按钮，一键在内置 PTY 抽屉执行 `codex login` 或 `agy acp --login`。 |
| **Conda 路径未注入 GUI 进程 PATH** | 从桌面图标启动 Electron 时找不到 `conda` / `agy` / `codex` | 依次使用项目配置的绝对路径、继承的 PATH、常见安装位置；向用户展示解析到的程序与版本。 |
| **超大 Git Diff 撑爆审查上下文** | 某次改动生成了大二进制文件或数千行锁文件，直接喂给 Carbon 会截断 | 生成 Diff 前自动过滤二进制、`.simflow/`、`*.mp4`、`*.png`、lockfile，并对超长单文件采用“变更目录树 + 核心文件 hunk 优先”策略，让 Carbon 按需用工具读取完整文件。 |
| **仿真死循环或内存泄漏** | 控制器发散导致仿真脚本卡死或 OOM | 每个 MuJoCo 任务强制绑定 `timeout_seconds` + Linux 独立进程组 PGID，超时按 §5.3 停止所属进程组，并将已输出的 `stderr` 截尾回传给架构师分析原因。 |

---

## 10. 分阶段验收用例

| 阶段 | 操作 | 可观察的通过条件 |
|---|---|---|
| 0 · 真实协议 | 分别完成一次 Codex 与 AGY 的短会话，记录版本、模型选项、文本通知和终态；分别探测取消、审批和恢复能力 | 每个适配器列出实测支持项及缺失项；任一方登录失效时能指出对应节点。保存脱敏协议样本供后续回归。 |
| 1 · 群聊交接 | 群聊发两条需求，在 Neon 私窗发一条修改意见，模拟 Turn 已投递但回执丢失 | 群聊水位只在确认后推进；私窗正文不进共享摘要；未知状态可定位到具体 Turn，对账后继续。 |
| 1 · 回环与重复事件 | 第 1 轮 Carbon 两次打回后批准，重复投递一次完成通知，再令仿真未达标 | 前两次只累加审查尝试；同一个快照仅创建一个仿真任务；反馈后进入第 2 轮，审查次数归零。 |
| 1 · 审批与工作树 | 在断点关闭 UI，再次打开后双击放行；另测持锁写进程未退出时租约过期 | 每次断点只放行一次；第二个写者等到旧进程退出。恢复历史候选时，原工作树未提交改动可找回。 |
| 2 · 指标与边界值 | 固定场景和 seed，以严格小于 0.015 m 为目标，分别输入 0.0184、0.0150、0.0149 m；另测缺字段、发散与超时 | 前两项未达标，第三项在其余门槛均通过时可送人工审查；坏报告有独立诊断。达到最大轮次仍未达标时显示 `exhausted`。 |
| 2 · 可复现实验 | 对同一冻结提交按相同配置重复运行，并在另一个 Run 继续修改源码 | 两次报告可追溯到相同资源、配置和 seed，指标在项目声明的数值容差内；并发修改不进入该实验。 |

实施顺序建议：先让真实 CLI 各完成一个 Turn，再用可重放的本地协议样本跑通审查打回、断线和重复审批，最后用选定的 Conda 场景验证数值闭环。默认交接暂停位置与首个真实机器人场景仍按产品规划的待确认项处理。
