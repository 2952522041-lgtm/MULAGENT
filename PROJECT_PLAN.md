# SimFlow Studio — 面向 MuJoCo 仿真的多 Agent 协作桌面应用功能规划与架构设计

> **文档状态**：V1.0 初稿（调研思考与架构规划阶段，待需求确认后进入原型开发）  
> **目标场景**：本地优先（Local-First）的多 Agent 协作桌面端基础框架，首发深度适配 **MuJoCo 仿真与机器人控制科研开发闭环**（如微纳多机器人协同控制、轨迹规划、同步控制、Python/C++/ROS2/ESP32 联调与仿真验证）。  
> **核心理念**：**Codex 级操作体验** + **ComfyUI 式可视化节点编排** + **右侧多 Agent 实时聊天小窗** + **MuJoCo 量化仿真反馈闭环**。

---

## 目录

1. [项目背景与核心目标](#1-项目背景与核心目标)
2. [关键技术问题解答：用 CLI 方便吗？（接入方案深度对比）](#2-关键技术问题解答用-cli-方便吗接入方案深度对比)
3. [GitHub 开源项目全景调研与借鉴清单](#3-github-开源项目全景调研与借鉴清单)
4. [产品形态与 UI/UX 界面规划](#4-产品形态与-uiux-界面规划)
5. [多 Agent 角色分工与 ComfyUI 式节点系统设计](#5-多-agent-角色分工与-comfyui-式节点系统设计)
6. [系统技术架构与核心工程机制](#6-系统技术架构与核心工程机制)
7. [MuJoCo 仿真闭环与标准化评测协议](#7-mujoco-仿真闭环与标准化评测协议)
8. [技术栈选型与项目目录规划](#8-技术栈选型与项目目录规划)
9. [分阶段实施路线图（Roadmap）](#9-分阶段实施路线图roadmap)
10. [待你确认的关键问题（Open Questions）](#10-待你确认的关键问题open-questions)

---

## 1. 项目背景与核心目标

在机器人控制与 MuJoCo 仿真科研开发中，单一模型或单一聊天窗口往往存在明显的瓶颈：
- **架构推导与工程实现割裂**：擅长数学推导、控制律设计、算法架构的高推理模型（如 **GPT-6.2 Astra Max / Codex**）与擅长长上下文工程落地、MuJoCo/Python/C++/ROS2/ESP32 代码实现及重构审查的模型（如 **Google Antigravity 体系的 Neon Extra High / Carbon High**）分散在不同客户端中，需要大量人工复制粘贴上下文。
- **缺乏显式的协作拓扑与数据流控制**：多 Agent 并发改代码容易冲突，且难以直观看到“当前谁在干活、方案传给了谁、仿真报错是否回流给了架构师”。
- **仿真实验与代码迭代断链**：运行 MuJoCo 仿真、提取轨迹误差/稳定性/物理发散指标、截屏录视频再手动贴回给模型分析，迭代效率极低。

### 本项目要构建的基础框架目标

1. **双厂商多 Agent 原生协作（BYOS 零额外 API 费）**：在同一项目工作区内原生驱动 **OpenAI Codex（GPT-6.2 Astra Max）** 与 **Google Antigravity / AGY（Neon Extra High、Carbon High 等）**，直接复用本机已有订阅与登录态。
2. **Codex 一致的操作页面 + ComfyUI 节点编排 + 右侧多小窗聊天**：
   - 保留 Codex 桌面端高效的 **项目 / Thread / Git Worktree / Diff 审查 / 人工审批** 工作流；
   - 中间主区提供类似 **ComfyUI 的可视化节点工作流画布**，直观定义“GPT 做架构 → Gemini 做实现/审查 → MuJoCo 做实验 → 结果反馈回 GPT”的闭环拓扑；
   - 右侧提供 **多 Agent 实时聊天小窗口区**（默认上方 Codex、下方 AGY，支持多小窗并行/分屏/聚焦），既能全自动流转，也能随时在任意小窗人工插话接管。
3. **可扩展的基础框架（先 MuJoCo，后通用）**：内核是通用的多 Agent 编排引擎与桌面壳，MuJoCo 仿真评测以标准节点插件和规范协议（Sim Contract + 可选 MCP）接入，后续可轻松扩展至 Gazebo、Isaac Sim、ROS2 实机或纯软件工程项目。

---

## 2. 关键技术问题解答：用 CLI 方便吗？（接入方案深度对比）

> **核心结论：用本地安装的 `codex` 和 `agy` CLI 二进制文件非常方便且是最佳路径——但底层千万不要做成“模拟黑框终端抓屏幕文本（PTY Scraping）”，而应该调用两者官方内置的“结构化协议守护进程模式（JSON-RPC 2.0）”。**

### 2.1 本机环境实测发现（关键利好）

对当前 Linux 开发机环境进行检查后，确认了以下重要事实：
- **`agy` CLI（v1.5.17）已就绪**（`/home/yusicheng/.local/bin/agy`），且原生内置了两大极其适合做桌面编排的协议能力：
  1. **`agy acp`**：官方原生 **Agent Client Protocol (ACP)** `stdio` JSON-RPC 2.0 服务器，支持 `--process-per-session`（按会话进程隔离）、`--sandbox`、`--add-dir`、流式思考与工具审批回调。
  2. **`agy -p --input-format stream-json --output-format stream-json`**：原生双向 NDJSON 流式模式，同时支持 `--model`、`--effort (low|medium|high|xhigh|max)`、`--mode (accept-edits|auto|plan)`、`--conversation <id>`（续聊）以及 **`--json-schema`**（强制结构化 JSON 输出，极适合审查节点/交接节点！）。
- **`codex` CLI 入口已存在**（`/home/yusicheng/.local/bin/codex` 符号链接，指向 `~/.codex/packages/standalone/current/bin/codex`）。
  - OpenAI 官方 `openai/codex`（Rust 核心 `codex-rs`）内置了 **`codex app-server`**——这正是 **OpenAI 官方 Codex 桌面客户端和 VS Code 插件自己在用的底层 JSON-RPC 2.0 引擎**！支持 `thread/start`、`turn/start`、`thread/resume`、`thread/fork`、实时流式 delta、双向工具执行审批、`TurnDiff` 追踪与 Git Worktree 管理。
  - 此外，开源社区还维护了官方 ACP 桥接器 [`agentclientprotocol/codex-acp`](https://github.com/agentclientprotocol/codex-acp)，可将 Codex 同样暴露为标准 ACP 服务。

### 2.2 四种接入方案全面对比

| 维度 | 方案 A：PTY 伪终端套壳 (`node-pty` + `xterm.js`) | 方案 B：直接调 HTTP API / Python SDK | 方案 C：本地 CLI 结构化协议 (`codex app-server` + `agy acp`) ⭐ | 方案 D：全统一 ACP (`codex-acp` + `agy acp`) |
|---|---|---|---|---|
| **账号与费用** | 复用现有订阅（零额外费） | OpenAI API 需按 Token 另付高额费用 | **复用本机 Codex & AGY 订阅（BYOS）** | **复用本机订阅（BYOS）** |
| **Coding Agent 完整度** | 完整（原生 CLI 能力） | 极差（需自行重写 Codex 全套工具链/沙箱/审批） | **100% 完整**（原生文件读写、沙箱、MCP、Skills、会话持久化） | 95%+（少数 Codex 独有高级特性可能略滞后） |
| **Codex 同款 UI 体验** | 差（只能看终端字符，难做富卡片/内联 Diff/审批按钮） | 可自绘但开发量巨大 | **极佳**（直接拿到官方同款结构化事件流与 `TurnDiff`） | 极佳（标准事件流，一套渲染器通吃） |
| **ComfyUI 节点间自动传数据** | 极难（需用正则硬解析 ANSI 终端输出，极易崩） | 容易 | **极佳**（结构化 `turn_complete` + 工件文件 + `--json-schema`） | **极佳**（标准 ACP Session Turn 结果） |
| **开发维护成本** | 低但上限太低 | 极高 | **中低（需写 2 个薄 Adapter）** | **最低（只需 1 套 ACP Client）** |

### 2.3 最终推荐：混合双协议 Adapter 架构（方案 C 为主，兼容方案 D）

在后端设计一层极薄的 **`AgentRuntimeAdapter` 统一抽象层**：
- **Codex Runtime**：默认直连 **`codex app-server`（JSON-RPC 2.0 over stdio/WS）**，100% 释放 Codex 原生体验（线程分叉、Diff 追踪、双向审批、模型/推理强度切换）；同时预留 `codex-acp` 作为可选后端。
- **AGY Runtime**：默认直连 **`agy acp`（ACP JSON-RPC 2.0 over stdio）** 运行长会话节点（Neon Extra High / Carbon High），并在需要强制结构化 JSON 输出的自动化节点中支持切换 `agy --input-format stream-json --output-format stream-json --json-schema`。
- **可选辅助 PTY 终端**：仅在需要人工执行 `codex login` / `agy acp --login` 或进入仿真环境手动调试命令时，提供内置终端抽屉，不承担主业务数据流转。

```mermaid
flowchart LR
    UI["Desktop UI (Codex Shell + ComfyUI Canvas + Multi-Chat Dock)"]
    Bus["Unified Event Bus & Workflow Engine"]
    AdapterC["CodexAdapter (JSON-RPC 2.0)"]
    AdapterA["AgyAdapter (ACP / Stream-JSON)"]
    AdapterS["MuJoCoSimRunner (Python / MCP)"]
    CodexBin["codex app-server (GPT-6.2 Astra Max)"]
    AgyNeon["agy acp (Neon Extra High)"]
    AgyCarbon["agy acp (Carbon High)"]
    MuJoCo["MuJoCo Physics & Evaluator"]

    UI <--> Bus
    Bus <--> AdapterC
    Bus <--> AdapterA
    Bus <--> AdapterS
    AdapterC <--> CodexBin
    AdapterA <--> AgyNeon
    AdapterA <--> AgyCarbon
    AdapterS <--> MuJoCo
```

---

## 3. GitHub 开源项目全景调研与借鉴清单

调研了 2025–2026 年 GitHub 上最活跃、架构最成熟的开源项目，按你的四大核心需求分类梳理**具体可参考/借鉴的架构与代码模块**：

### 3.1 Codex 风格桌面客户端与 `app-server` 实践

| 项目 | 仓库地址 | 技术栈 | 核心特点 | 我们最值得借鉴的部分 |
|---|---|---|---|---|
| **OpenAI Codex** | [openai/codex](https://github.com/openai/codex) | Rust (`codex-rs`) | 官方开源仓库，包含 `app-server`、`app-server-protocol`、`TurnDiffTracker`、`exec-server` | **直接对照 `codex-rs/app-server-protocol` 定义我们的 TypeScript JSON-RPC 类型与审批状态机**。 |
| **CodexMonitor** | [Dimillian/CodexMonitor](https://github.com/Dimillian/CodexMonitor) | Tauri v2 + React + Vite + TS | 最成熟的开源 Codex 桌面编排器，MIT 协议，专为多项目/多 Thread 管理 Codex 设计 | **借鉴其 UI 信息架构与 `app-server` 生命周期管理**：按 Workspace 启动 `codex app-server`、左侧项目/Thread 列表、Model/Reasoning Effort 切换、Git Worktree 隔离、Diff 侧边栏、Composer 自动补全。 |
| **T3 Code** | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) | Electron / Web + TS | 开源 BYOS 本地多 Agent 控制平面（支持 Codex、Claude Code 等） | **借鉴其“运行中插话纠偏（Mid-run Steering）”与“Follow-up 消息队列”交互**，解决多 Agent 跑偏时的人工即时接管。 |

### 3.2 多 Agent 统一编排、ACP 协议与 Worktree 隔离

| 项目 | 仓库地址 | 技术栈 | 核心特点 | 我们最值得借鉴的部分 |
|---|---|---|---|---|
| **Emdash** | [generalaction/emdash](https://github.com/generalaction/emdash) | Electron + pnpm Monorepo (Nx) + TS + React | Apache-2.0，跨平台多 CLI Agent 并行桌面端（支持 25+ CLI、ACP + PTY 双运行时） | **架构最贴近本项目的“基础框架”参考**：借鉴其 `packages/core`（Provider 插件注册）、`packages/chat-ui`（标准 ACP 对话渲染器）、Git Worktree 每任务隔离和 Diff 门禁审核。 |
| **Agent Client Protocol (ACP)** | [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol) & [codex-acp](https://github.com/agentclientprotocol/codex-acp) | TS / Python / Rust SDK | AI Coding Agent 与编辑器/客户端间的开放标准协议（Agent 界的 LSP） | **直接使用官方 ACP TypeScript SDK 对接 `agy acp`**，省去手写协议解析的踩坑成本，且未来可零成本扩展其他支持 ACP 的 Agent。 |
| **Vibe Kanban** | [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) | Rust + React + SQLite | 看板驱动的多 Agent Worktree 编排工具 | **借鉴其本地 SQLite 任务状态管理与 Worktree 自动清理/合并体验**。 |
| **Paradev (原 Superset)** | [ParadevAI/Paradev](https://github.com/ParadevAI/Paradev) | Electron / Daemon + TS + MCP | 无头后台守护进程 + 多 Worktree 并行运行环境 | **借鉴其 Daemon-UI 解耦设计**（编排引擎常驻后台，UI 重启不断流，支持长时间通宵跑仿真迭代）。 |

### 3.3 ComfyUI 风格可视化节点画布与 AI 工作流引擎

| 项目 | 仓库地址 | 技术栈 | 核心特点 | 我们最值得借鉴的部分 |
|---|---|---|---|---|
| **XYFlow (React Flow v12+)** | [xyflow/xyflow](https://github.com/xyflow/xyflow) | React + TS (`@xyflow/react`) | 现代节点式可视化编程的绝对事实标准，性能极强，生态完善 | **直接作为中间画布的底层库**：支持自定义复杂 React 节点卡片、类型化彩色 Handle（端口）、自定义动画连线、MiniMap、节点分组（Subflows）及 Elkjs/Dagre 自动布局。 |
| **Rivet** | [Ironclad/rivet](https://github.com/Ironclad/rivet) | Electron/Tauri + React + TS | 专为复杂 AI Agent 打造的开源桌面可视化节点编排环境 | **重点借鉴其“图执行引擎（Graph Processor）”设计**：包括有环循环（Loop Controller）、条件分支、实时执行状态高亮、点击节点/连线回溯每一轮运行快照（Execution Trace）。 |
| **OpenFlow / Sim** | [SeeRay11/OpenFlow](https://github.com/SeeRay11/OpenFlow) / [simstudioai/sim](https://github.com/simstudioai/sim) | React Flow + Agent Engine | 面向 Planner → Architect → Coder 的可视化多 Agent 拖拽流水线 | **借鉴其角色节点模板设计与连线 Prompt/Payload 映射交互**。 |
| **CanvasDown** | [ssota-labs/canvasdown](https://github.com/ssota-labs/canvasdown) | TS / React Flow DSL | 面向 React Flow 的类 Mermaid 文本 DSL | **借鉴其工作流图序列化思想**：将画布保存为可读的 `.simflow.json`（或轻量 DSL），方便放进 Git 仓库版本管理，甚至让 Codex 直接帮你修改/生成工作流拓扑！ |

### 3.4 MuJoCo 自动化仿真与闭环工具链

| 项目 | 仓库地址 | 核心特点 | 我们最值得借鉴的部分 |
|---|---|---|---|
| **MuJoCo Official** | [google-deepmind/mujoco](https://github.com/google-deepmind/mujoco) | 原生 Python API + `mujoco.Renderer` (`MUJOCO_GL=egl/osmesa`) + 官方 `wasm/` | **直接采用原生 `mujoco.Renderer` 离屏渲染输出 MP4/关键帧 PNG** 给 UI 播放和多模态模型审阅；后续可用 `mujoco_wasm` 或一键拉起本地 `mujoco.viewer` 做交互式 3D 检查。 |
| **mujoco-mcp** | [sandraschi/mujoco-mcp](https://github.com/sandraschi/mujoco-mcp) | 将 MuJoCo 封装为 MCP Server（场景加载、仿真状态机、批量参数扫描、轨迹记录） | **借鉴其仿真任务队列、参数扫描（Population Sweep）与轨迹 `trajectory.jsonl` 规范**；并可将 MuJoCo MCP 直接挂载给 Neon / Codex 使用。 |
| **mujoco-agent** | [agent-next/mujoco-agent](https://github.com/agent-next/mujoco-agent) | 基于 MuJoCo + MCP 的多机器人协同与 PID/轨迹优化实验框架 | **借鉴其面向控制任务的遥测采集与多机器人状态反馈结构**。 |

---

## 4. 产品形态与 UI/UX 界面规划

用户期望的视觉与交互核心可以概括为：**“整体操作感与 Codex Desktop 一致，中间是类似 ComfyUI 的节点连线画布，右侧以多个小窗口同时呈现 Codex（上方）和 AGY 等多个 Agent 的聊天界面，且全部隶属于同一个项目空间。”**

### 4.1 整体三栏工作台布局（Wireframe）

```text
+============================================================================================================+
| [SimFlow]  Project: micro-nano-swarm (main) | Worktree: run-014 | [▶ Run] [⏸ Pause] [⟳ Step] [Iter 2/5] |⚙|
+------------------+------------------------------------------------+----------------------------------------+
|  LEFT SIDEBAR    |          CENTER WORKSPACE (主操作区)            |    RIGHT MULTI-AGENT CHAT DOCK         |
|  (Codex Style)   |  Tabs: [● Workflow画布] [Diff审查] [MuJoCo实验] |    布局: [上下分屏] [网格] [专注当前]    |
|                  +------------------------------------------------+----------------------------------------+
| > PROJECTS       |                                                | ┌─ [🟣 Codex · GPT-6.2 Astra Max] ─▲─┐ |
|   ● micro-nano   |    ┌──────────────────────────────┐            | │ 状态: ● Ready | 主架构师·科研大脑   │ |
|   ○ bipedal-rl   |    │ 🟣 Architect (Codex)         │            | ├────────────────────────────────────┤ |
|                  |    │ GPT-6.2 Astra Max            │            | │ [Thinking v] 推导多机同步滑模控制律 │ |
| > WORKFLOW RUNS  |    │ ● Done (Iter 2)  [1m 12s]    │            | │ 已更新控制律：                     │ |
|   ● #014 同步控制 |    └──────┬────────────────┬──────┘            | │ $$\dot{s} = -k_1 s - k_2\text{sgn}$$│ |
|   ○ #013 PID调参 |    spec_v2 │                ▲ eval_v1 (RMSE偏高)│ │ 📄 产出: specs/sync_ctrl_v2.md      │ |
|                  |            ▼                │                  | │ [📤 下发到下游 AGY] [🔍 查看Spec]  │ |
| > WORKTREES      |  ┌───────────────────┐ ┌────┴──────────────┐   | ├────────────────────────────────────┤ |
|   ⎇ feat/run-014 |  │ 🔵 Lead Dev (AGY) │ │ 🟠 MuJoCo Sim     │   | │ @文件 /命令  给 Codex 发指令... [↵] │ |
|   +3 -1 files    |  │ Neon Extra High   │ │ Eval & Telemetry  │   | └────────────────────────────────────┘ |
|                  |  │ ⟳ Coding...       ├─► RMSE: 0.018m      │   | ═══════════ 拖拽调节上下高度 ═══════════ |
| > SIM HISTORY    |  └────────┬──────────┘ │ Stab: PASS        │   | ┌─ [🔵 AGY · Neon Extra High] [🟢Carbon]┐|
|   Iter #2 0.018m |     diff  │ ▲ review   │ [▶ 看仿真视频]     │   | │ 状态: ⟳ Editing ctrl.py | 主开发   │ |
|   Iter #1 0.084m |           ▼ │          └───────────────────┘   | ├────────────────────────────────────┤ |
|                  |  ┌───────────────────┐                         | │ 📥 已接收来自 Codex 的 spec_v2.md  │ |
| > TOOLS & HEALTH |  │ 🟢 Reviewer (AGY) │                         | │ ⚙ edit_file: src/smc_controller.py │ |
|   ● codex vX.Y   |  │ Carbon High       │                         | │ ⚙ run_command: pytest tests/       │ |
|   ● agy v1.5.17  |  │ ○ Waiting         │                         | │ ┌─ ⚠ 需要审批 ──────────────────┐  │ |
|   ● mujoco env   |  └───────────────────┘                         | │ │ 运行仿真脚本 run_sim.py        │  │ |
|                  |                                                | │ │ [✓ 允许本次] [✓ 本轮自动] [✗ 拒绝]│ │ |
| [Skills] [MCP]   |  (ComfyUI 风格无限画布: 拖拽连线 / 断点 / 缩放)  | │ └───────────────────────────────┘  │ |
|                  |                                                | ├────────────────────────────────────┤ |
|                  |                                                | │ @文件  随时插话指导 Neon...     [↵] │ |
+------------------+------------------------------------------------+----------------------------------------+
| [底栏折叠抽屉]  [终端 / PTY]  [仿真实时日志]  [节点数据流检查器 (Handoff Inspector)]  [待审批: 1]             |
+============================================================================================================+
```

### 4.2 贴合 Codex 体验的关键交互细节（已结合视觉精简与群聊协作重构）

为了让操作页面达到“和 Codex 一致”的简洁、克制与高效，确立以下核心交互规范：
1. **极简工程暗色/中性美学（拒绝彩虹霓虹框）**：
   - 节点全部采用统一中性卡片 + 1px 极细边框 + **单颗 8px 语义小圆点**（紫=Codex、蓝=AGY Neon、绿=AGY Carbon、橙=MuJoCo），大量留白；
   - 左侧栏回归纯正 Codex 结构：**仅保留项目与会话运行列表**（支持一键收起），分支进顶栏、环境健康收进左下角状态点；
   - 画布默认干净腾空，不放常驻底栏/小地图/视频区（Diff 审查与 MuJoCo 仿真视频/曲线放入顶部分段 Tab，按需切换）。
2. **全区域自由可调（Resizable Split Panes）+ 真·无限交互画布**：
   - **两条垂直分界线**（左栏↔画布、画布↔右侧聊天）以及右侧分屏模式下的**水平分界线**（上窗↔下窗）全部支持鼠标自由拖拽调节比例，并持久化记住用户偏好布局；
   - 中间工作流画布支持 **按住空白拖拽平移（Pan）、滚轮缩放（Zoom）、拖拽任意节点自由排布（连线动态跟随）、一键居中复位**。
3. **节点级全量模型与思考强度热切换**：
   - 每个 Codex / AGY 节点卡片上（以及右侧聊天栏标题中）内置紧凑的 **`[模型 ▾]` + `[思考强度 ▾]`** 双选择器；
   - **全动态拉取，不写死列表**：Codex 节点通过 `codex app-server` 动态拉取账号下全部可用模型及所有支持的 Reasoning Effort 档位；AGY 节点通过本机 `agy models` / ACP 能力拉取全部可用模型及 `agy` 原生全部 5 档思考强度（`low / medium / high / xhigh / max`），节点与聊天窗口实时双向同步。
4. **“共享群聊共识（War Room）+ 独立执行小窗”双轨沟通机制**（核心协作闭环）：
   - **解决“我该跟谁说、新想法从哪提”的痛点**：
     - **阶段 1 — 群聊对齐需求（`💬 群聊共识` 模式）**：你提出一个新想法或改进时，直接发在共享群聊里（默认 `@All`，也支持定向 `@Codex` / `@Neon` / `@Carbon`）。群聊完整记录落盘为 Run 级共享记忆 `room_transcript.jsonl`，**Codex 和 AGY 均实时可见彼此与你的对话**；
     - **主动多视角提问澄清**：收到你的想法后，Codex 从**数学/控制算法/系统架构**视角提问，AGY Neon 从**MuJoCo/Python/C++/ROS2/ESP32 工程约束**视角提问（AGY Carbon 视需要补充边界问题）。你在群聊里统一回答后，系统自动汇总为 `consensus.md`；
     - **阶段 2 — 一键启动工作流**：点 `▶ 启动工作流`，画布节点立刻点亮并开始接力执行；各 Agent 的**大量工具调用、改代码、跑测试、命令审批**沉淀在各自的独立工作窗内，不把群聊刷屏，只把**里程碑摘要、阻塞问题与仿真结果**同步回群聊主线；
     - **阶段 3 — 随时分屏盯盘或中途插话**：右侧支持一键在 **`💬 群聊共识`** / **`◫ 双窗分屏`（上下窗口可自由任选 群聊 / Codex / Neon / Carbon 任意两两组合）** / **`◎ 单窗专注`** 间切换。全局新需求回群聊说，单点代码微调直接进对应 Agent 小窗说！
5. **统一全局审批与画布双向联动**：
   - 点击画布任意节点 → 右侧单窗/分屏自动聚焦对应 Agent（点击 MuJoCo 节点则切入 `MuJoCo` 实验视图）；
   - 点击画布连线（Edge）→ 查看或编辑交接内容并可开关断点；
   - 无论 Codex 还是 AGY 触发命令/写文件审批，都在对应小窗内联渲染简洁审批条，绝不漏批。

---

## 5. 多 Agent 角色分工与 ComfyUI 式节点系统设计

### 5.1 默认内置拓扑：双模型三角色 MuJoCo 闭环模板

精准对应规划架构图，开箱即内置 **“MuJoCo 科研仿真闭环（Astra + Neon + Carbon + Sim）”** 标准模板：

```mermaid
flowchart TD
    Goal["0. 任务目标与约束输入 (Goal Node)"]
    Astra["1. GPT-6.2 Astra Max (Codex - 主架构师/科研大脑)"]
    Neon["2. Neon Extra High (AGY - 主开发 Agent)"]
    Carbon["3. Carbon High (AGY - 辅助开发与代码审查)"]
    Sim["4. MuJoCo 仿真实验节点 (物理/控制/轨迹评测)"]
    Gate["5. 收敛判定与循环门控 (Loop Gate)"]
    Done["6. 人工审查 Diff 与合并主分支 (Merge/Ship)"]

    Goal -->|"需求与物理约束"| Astra
    Astra -->|"技术方案 spec.md / 任务清单"| Neon
    Astra -.->|"架构基准 / 审查清单"| Carbon
    Neon -->|"代码变更 Worktree Diff"| Carbon
    Carbon -->|"Review 不通过: 修正意见"| Neon
    Carbon -.->|"架构级冲突: 反馈架构师"| Astra
    Carbon -->|"Review 通过: 放行仿真"| Sim
    Neon -->|"可跳过审查直连 (快速调试模式)"| Sim
    Sim -->|"metrics.json + 曲线图 + 仿真视频"| Gate
    Gate -->|"指标达标 / 达到最大轮次"| Done
    Gate -->|"未达标: 失败诊断与误差报告回流"| Astra
```

### 5.2 ComfyUI 风格类型化节点与端口体系（Typed Node & Port System）

借鉴 ComfyUI 的**端口类型颜色匹配规则**，只有数据类型兼容的端口才能相连，杜绝瞎连线：

| 端口类型 (`PortType`) | 颜色标识 | 携带数据结构 | 说明 |
|---|---|---|---|
| `goal` | ⚪ 灰白 | `{ objective, constraints, targetMetrics }` | 用户初始任务与验收指标 |
| `spec` | 🟣 紫色 | `{ specPath, summary, formulas, tasks[] }` | 架构师产出的数学推导、控制律与接口规范 |
| `worktree` | 🔵 蓝色 | `{ worktreePath, branch, commitSha, changedFiles[] }` | 代码工作区状态指针（不传大文本，传路径与 Diff 摘要） |
| `review` | 🟢 绿色 | `{ approved: boolean, severity, issues[], patchPath? }` | 代码审查结论、数值/单位问题清单或重构补丁 |
| `sim_report` | 🟠 橙色 | `{ passed, metrics{}, plots[], videoPath, errorLogs }` | MuJoCo 仿真量化报告、误差曲线图、视频帧与异常日志 |
| `control` | 🟡 黄色 | `{ action: "continue" \| "retry" \| "stop", iteration }` | 循环计数、收敛条件判断与人工放行控制信号 |

### 5.3 内置基础节点库（可扩展插件架构）

1. **Agent 节点（核心执行单元）**：
   - `CodexAgentNode`：绑定 `codex app-server`，可配模型（如 `gpt-6.2-astra-max` 等）、Reasoning Effort、Role System Prompt、文件权限（只读代码 / 仅写 `docs/` / 全可写）、是否复用会话记忆。
   - `AgyAgentNode`：绑定 `agy acp`（或 `stream-json`），可配模型（`Neon Extra High` / `Carbon High` / 自定义模型名）、`--effort`、Execution Mode（`plan` / `accept-edits` / `auto`）、是否强制 JSON Schema 输出。
   - *扩展性*：未来新增 `ClaudeCodeNode` 或 `LocalLLMNode` 只需实现同一 `AgentRuntimeAdapter` 接口并注册新节点卡片。
2. **实验与工程节点**：
   - `MuJoCoSimNode`：配置 Python 环境、MJCF 场景路径、入口命令、超时时间、离屏渲染开关（`MUJOCO_GL=egl/osmesa`）、多组参数扫描表（Parameter Sweep）。
   - `ShellCheckNode`：运行 `pytest`、`colcon build`（ROS2）、`cmake`（C++）、`pio build`（ESP32）等编译与单测门禁节点。
3. **流程控制与人工节点**：
   - `LoopGateNode`：定义收敛表达式（如 `metrics.traj_rmse < 0.01 && metrics.diverged == false`）与最大迭代次数 `maxIterations`。
   - `HumanApprovalNode`：显式暂停节点，等待用户在界面查看 Diff / Spec / 仿真视频并输入补充批注后再往下游流转。
   - `ContextMergerNode`：将多路上游输入（例如：上一轮 `spec.md` + 最新 `sim_report` + 历史迭代指标趋势表）按模板组装成精炼的下游 Prompt。

---

## 6. 系统技术架构与核心工程机制

### 6.1 分层系统架构

```mermaid
flowchart TB
    subgraph Renderer["Frontend UI (React 19 + TypeScript + Vite)"]
        Shell["Codex-Style App Shell (Sidebar / Worktree / Diff View)"]
        Canvas["ComfyUI Node Canvas (@xyflow/react v12 + Zustand)"]
        ChatDock["Multi-Agent Chat Dock (Codex Pane + AGY Panes + KaTeX)"]
        SimLab["MuJoCo Lab View (ECharts 曲线 + MP4 播放器 + 指标对比表)"]
    end

    subgraph Daemon["Local Orchestration Core (Node.js / TS Daemon)"]
        GraphEngine["Cyclic Workflow Execution Engine (DAG + Loop + Breakpoints)"]
        HandoffMgr["Artifact & Handoff Context Store (.simflow/runs/...)"]
        WorktreeMgr["Git Worktree & Lock Manager (simple-git)"]
        ApprovalHub["Unified Permission & Approval Router"]
        DB["SQLite Store (Projects / Runs / Turns / SimMetrics)"]
        subgraph Adapters["Runtime Adapters"]
            CAdapter["CodexAppServerAdapter (JSON-RPC 2.0)"]
            AAdapter["AgyAcpAdapter (ACP / Stream-JSON)"]
            SAdapter["MuJoCoRunnerAdapter (Subprocess / MCP)"]
        end
    end

    subgraph OS["Local Machine / Remote SSH"]
        CodexProc["codex app-server"]
        AgyProc1["agy acp (Neon)"]
        AgyProc2["agy acp (Carbon)"]
        PySim["Python / Conda / ROS2 / MuJoCo"]
        GitRepo["User Git Repository + .simflow/worktrees"]
    end

    Renderer <-->|"IPC / Local WebSocket"| Daemon
    CAdapter <--> CodexProc
    AAdapter <--> AgyProc1
    AAdapter <--> AgyProc2
    SAdapter <--> PySim
    WorktreeMgr <--> GitRepo
```

### 6.2 核心工程机制 1：统一事件模型（Unified Agent Event）

屏蔽 `codex app-server` 与 `agy acp` 协议差异，前端所有聊天小窗、节点状态灯、审批流只消费一套标准事件：

```typescript
export type UnifiedAgentEvent =
  | { type: "session_ready"; nodeId: string; runtime: "codex" | "agy"; sessionId: string }
  | { type: "status_changed"; nodeId: string; status: "idle" | "thinking" | "tooling" | "waiting_approval" | "done" | "error" }
  | { type: "thinking_delta"; nodeId: string; turnId: string; text: string }
  | { type: "text_delta"; nodeId: string; turnId: string; text: string }
  | { type: "tool_call_start"; nodeId: string; callId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool_call_end"; nodeId: string; callId: string; ok: boolean; outputSummary: string }
  | { type: "approval_request"; nodeId: string; requestId: string; kind: "command" | "file_write" | "network"; detail: string }
  | { type: "file_diff"; nodeId: string; files: Array<{ path: string; additions: number; deletions: number; patch: string }> }
  | { type: "turn_complete"; nodeId: string; turnId: string; finalText: string; usage?: { inputTokens?: number; outputTokens?: number }; artifacts: string[] }
  | { type: "error"; nodeId: string; code: string; message: string };
```

### 6.3 核心工程机制 2：Git Worktree 防冲突与共享协作策略

多 Agent 在同一代码仓库协作的最大痛点是文件互相覆盖。本框架设计 **两级可配隔离模式**：

1. **模式 A（默认推荐）：Run 级外置独立 Worktree + 角色写锁**
   - 每次新建 Workflow Run，系统自动基于选定基线 SHA 在项目目录外的应用数据目录切出一个干净的 Git Worktree（分支 `simflow/run-014`），**绝不污染你的主工作目录，也不会产生嵌套仓库干扰**。
   - 在同一个 Run 的 Worktree 内实行“物理只读 + 串行写锁”边界：
     - **Codex（主架构师）**：默认物理只读项目源码，方案正文经由 Daemon 校验后原子写入 `.simflow/runs/run-014/specs/`；
     - **AGY Neon（主开发）**：在 SQLite `fencing_token` 租约保护下持有 Worktree 源码写权限，实现后自动提交快照 commit（如 `simflow(iter-2/neon): ...`）再释放写锁；
     - **AGY Carbon（辅助开发/审查）**：审查模式强制只读读取冻结的 `commit_sha`；若需执行跨模块重构，在 Neon 释放写锁后串行获取新租约并生成独立重构 commit。
   - **MuJoCo 仿真节点**：直接读取同一冻结 `commit_sha` 快照运行仿真，保证测的 100% 是该轮不可变代码。
2. **模式 B（进阶并行模式）：节点级子 Worktree**
   - 当你想让两个开发 Agent 并行推进不同子系统（例如一个写 PC 端 MuJoCo 仿真，一个写 ESP32 固件，或并行比较两种控制算法）时，为每个并行开发节点分配独立子 Worktree，最终由人工或 Review 节点执行合并。

### 6.4 核心工程机制 3：基于工件信封的上下文交接（Handoff Envelope）

为了避免“把 A 模型的 5 万字聊天记录一股脑复制给 B 模型导致上下文爆炸和注意力退化”，节点间连线遵循 **“轻信封 + 落盘工件 + 持久会话记忆”** 原则：

- **各自保留独立会话 + 全局共享群聊记录**：
  - 每次 Run 维护一份全体 Agent 共享可读的 **`room_transcript.jsonl`**（你提出的新想法、各 Agent 的澄清提问、你的答复以及提炼出的 **`consensus.md`**），保证 **Codex 与 AGY 对需求上下文 100% 同步**；
  - 进入执行后，Codex 复用自己的 `threadId`，Neon 和 Carbon 各自复用自己的 `conversationId` 沉淀各自高频的改代码/跑命令细节（避免刷爆群聊），仅将里程碑结论、阻塞问题和仿真汇报同步回群聊主线。
- **结构化落盘目录**：每次运行自动维护结构化实验档案：
  ```text
  .simflow/runs/run-014/
  ├── workflow.json              # 当前运行的节点画布快照（含各节点模型/坐标/连线）
  ├── room_transcript.jsonl      # 群聊共享讨论记录（你 + Codex + AGY 全体可见）
  ├── consensus.md               # 需求对齐共识摘要（启动工作流的共同基线）
  ├── summary_history.json       # 跨轮次仿真指标演变总表（方便架构师看收敛趋势）
  ├── iter_01/
  │   ├── spec.md                # Codex 架构方案与数学推导
  │   ├── handoff_to_dev.json    # 结构化任务清单与约束
  │   ├── neon_diff.patch        # Neon 工程实现改动
  │   ├── review.json            # Carbon 审查意见
  │   └── sim/
  │       ├── metrics.json       # MuJoCo 量化指标
  │       ├── plots/             # 轨迹误差/控制力矩/稳定性曲线
  │       ├── rollout.mp4        # 离屏渲染仿真视频
  │       └── keyframes/         # 关键异常时刻截图（供视觉模型直接查看）
  └── iter_02/
      └── ...
  ```
- **连线传引用而非全文**：例如 `MuJoCo -> Codex` 回传的 Prompt 仅包含：**本轮与历史轮次的指标对比摘要表 + 失败异常堆栈前 50 行 + `metrics.json` 与关键帧图片路径**。Codex 如有需要会自动用自身文件工具深挖源码。

### 6.5 核心工程机制 4：带环图的循环治理与防失控保护

ComfyUI 原生面向无环图（DAG），而仿真科研是典型的**反馈闭环（Cyclic Graph）**。编排引擎专门内置 4 项安全阀：
1. **迭代上限硬约束**：`LoopGateNode` 强制要求设置 `maxIterations`（默认 5，可调）与单轮超时时间。
2. **防震荡/无进展熔断**：若连续 2 轮仿真编译失败报错相同、或核心误差指标未改善超过阈值，自动暂停并提示人工介入。
3. **节点与连线断点**：任意连线可一键切换 `Auto（自动流转）` / `Pause（人工审阅后放行）`。
4. **一键紧急刹停（Kill Switch）**：随时中止正在执行的 Codex/AGY Turn 及失控的 MuJoCo 仿真子进程，不残留僵尸进程。

### 6.6 工作流图持久化规范示例（`.simflow.json`）

为了方便 Git 版本管理、模板复用甚至让 Codex 直接生成/调整拓扑，画布状态序列化为可读的声明式 JSON：

```json
{
  "schemaVersion": "1.0",
  "name": "MuJoCo Dual-Agent Control Loop",
  "worktreeMode": "shared_run_with_locks",
  "nodes": [
    {
      "id": "codex_architect",
      "type": "agent.codex",
      "label": "主架构师 · 科研大脑",
      "config": {
        "model": "gpt-6.2-astra-max",
        "reasoningEffort": "high",
        "writeScope": [".simflow/runs/*/specs/**"],
        "reuseSession": true
      }
    },
    {
      "id": "agy_neon_dev",
      "type": "agent.agy",
      "label": "主开发 Agent (MuJoCo/ROS2)",
      "config": {
        "transport": "acp",
        "model": "neon-extra-high",
        "effort": "xhigh",
        "mode": "accept-edits",
        "reuseSession": true
      }
    },
    {
      "id": "agy_carbon_review",
      "type": "agent.agy",
      "label": "辅助开发与代码审查",
      "config": {
        "transport": "acp",
        "model": "carbon-high",
        "effort": "high",
        "mode": "plan",
        "reuseSession": true
      }
    },
    {
      "id": "mujoco_sim",
      "type": "sim.mujoco",
      "label": "MuJoCo 仿真实验",
      "config": {
        "simConfigPath": ".simflow/sim.yaml",
        "timeoutSeconds": 180
      }
    },
    {
      "id": "convergence_gate",
      "type": "control.loop_gate",
      "label": "收敛判定门控",
      "config": {
        "maxIterations": 5,
        "passExpression": "report.exploded == false && report.metrics.traj_rmse_m < 0.015"
      }
    }
  ],
  "edges": [
    { "id": "e1", "kind": "forward", "source": "codex_architect", "sourcePort": "spec", "target": "agy_neon_dev", "targetPort": "spec", "breakpoint": true },
    { "id": "e2", "kind": "forward", "source": "agy_neon_dev", "sourcePort": "worktree", "target": "agy_carbon_review", "targetPort": "worktree", "breakpoint": false },
    { "id": "e3", "kind": "review_retry", "source": "agy_carbon_review", "sourcePort": "review", "target": "agy_neon_dev", "targetPort": "review", "condition": "review.approved == false" },
    { "id": "e4", "kind": "forward", "source": "agy_carbon_review", "sourcePort": "worktree", "target": "mujoco_sim", "targetPort": "worktree", "condition": "review.approved == true" },
    { "id": "e5", "kind": "forward", "source": "mujoco_sim", "sourcePort": "sim_report", "target": "convergence_gate", "targetPort": "sim_report" },
    { "id": "e6", "kind": "iteration_feedback", "source": "convergence_gate", "sourcePort": "sim_report", "target": "codex_architect", "targetPort": "sim_report", "condition": "gate.passed == false", "isFeedbackEdge": true }
  ]
}
```

---

## 7. MuJoCo 仿真闭环与标准化评测协议

为了让不同机器人/控制项目都能零改造成本接入本框架，设计极简、高扩展性的 **MuJoCo Sim Contract**。

### 7.1 两种仿真接入模式

1. **标准命令模式（零侵入，首选）**：
   用户在项目中放一个轻量配置 `.simflow/sim.yaml`（或直接在 MuJoCo 节点面板填写）：
   ```yaml
   name: "micro-nano-swarm-tracking"
   workdir: "."
   command: "conda run -n mujoco_env python scripts/eval_sim.py --out-dir ${SIMFLOW_OUT_DIR}"
   env:
     MUJOCO_GL: "egl"        # 无头 GPU 离屏渲染（无 GPU 自动降级 osmesa）
   timeout_seconds: 180
   pass_condition: "report.exploded == false && report.metrics.traj_rmse_m < 0.015 && report.metrics.sync_error < 0.008"
   ```
2. **内置标准评测脚手架 + 可选 MuJoCo MCP**：
   - 框架内置一个轻量 Python Helper 包（`simflow_mujoco`），提供现成的工具函数：一键检测 `qpos/qvel` 是否出现 `NaN/Inf`、穿透深度/接触力异常、计算 RMSE / 最大超调 / 收敛时间、使用 `mujoco.Renderer` 自动导出 `rollout.mp4` 和误差曲线图。
   - 可一键为项目挂载参考自 `sandraschi/mujoco-mcp` 的 **MuJoCo MCP Server**，让 AGY Neon 在写代码过程中也能交互式校验 MJCF XML 合法性、测试关节自由度与初始姿态。

### 7.2 标准化仿真评测输出（`metrics.json` 规范）

只要仿真脚本往 `${SIMFLOW_OUT_DIR}/metrics.json` 写入符合如下约定的 JSON，桌面端就能自动渲染 **多轮迭代对比折线图、状态徽章、并格式化回传给 Codex 架构师**：

```json
{
  "status": "completed",
  "exploded": false,
  "sim_duration_sec": 10.0,
  "wall_time_sec": 3.42,
  "realtime_factor": 2.92,
  "metrics": {
    "traj_rmse_m": 0.0184,
    "max_tracking_error_m": 0.0412,
    "sync_phase_error_rad": 0.0115,
    "settling_time_sec": 2.35,
    "control_effort_l2": 14.8,
    "max_penetration_m": 0.0002
  },
  "checks": [
    { "name": "physics_finite", "passed": true, "detail": "No NaN/Inf in qpos/qvel/qfrc" },
    { "name": "traj_rmse < 0.015", "passed": false, "detail": "Got 0.0184 > 0.015" },
    { "name": "control_stability", "passed": true, "detail": "Bounded oscillation after 2.35s" }
  ],
  "artifacts": {
    "video": "rollout.mp4",
    "plots": ["plots/trajectory_error.png", "plots/control_torque.png"],
    "keyframes": ["keyframes/t_2.5s.png", "keyframes/t_10.0s.png"]
  },
  "diagnostics": "第 2.1s 急转弯处同步误差突增，疑似控制器前馈补偿增益偏低导致相位滞后。"
}
```

### 7.3 仿真实验室可视化视图（Center Tab: `MuJoCo 实验`）

- **跨轮次指标对比看板**：用表格 + ECharts 折线图直观展示 `Iter 1 -> Iter 2 -> Iter 3` 中 `traj_rmse`、`settling_time`、物理稳定性等指标是否单调收敛。
- **离屏仿真视频 & 曲线图内联预览**：无需切出应用即可回放每一轮的 `rollout.mp4` 和误差曲线图。
- **一键打开原生交互式 3D Viewer**：提供 `[🧊 启动 MuJoCo Viewer]` 按钮，在需要鼠标拖拽视角/施加外力扰动时，直接拉起本机 `mujoco.viewer` 窗口观察实时仿真。

---

## 8. 技术栈选型与项目目录规划

### 8.1 桌面框架对比与推荐（结合你当前 Linux 环境）

你本机当前已安装 **Node.js v22.23.2 + pnpm + Python 3.14.4**，未安装 Rust/Cargo 工具链：

| 维度 | Electron + React + TS ⭐ 推荐 | Tauri v2 + React + Rust |
|---|---|---|
| **与本机环境匹配度** | **开箱即用**（Node 22 + pnpm 已有，零额外工具链配置） | 需安装 Rust/Cargo + Linux WebKitGTK 系统开发依赖 |
| **Linux 渲染一致性** | **极佳**（内置 Chromium，React Flow 复杂节点 + KaTeX + Monaco Diff + 视频播放无兼容坑） | Linux 上依赖 WebKitGTK，高频 Canvas/WebGL/视频解码偶发兼容问题 |
| **子进程与协议编排** | Node.js 原生 `child_process` + 官方 ACP TS SDK + `better-sqlite3` + `node-pty`，前后端同为 TypeScript | 需在 Rust 与 TS 之间维护双套类型定义与 Tauri IPC 命令 |
| **生态先例** | OpenAI Codex 桌面端、Antigravity 2.0、VS Code、Emdash、T3 Code 均采用 Electron | CodexMonitor 采用 Tauri（主打极致轻量） |
| **内存开销** | 略高（约 250–400MB，在 Linux 科研工作站上完全可接受） | 更低（约 80–150MB） |

> **架构保底设计**：将核心编排引擎独立封装为 `packages/daemon`（纯 Node/TS 本地服务），Electron 只作为薄桌面外壳。这样既享受 Electron 极速开发与 Linux 稳定渲染，又保留未来无缝切换 Web 远程访问或 Tauri 外壳的可能。

### 8.2 推荐完整技术栈

- **桌面端与构建**：Electron + `electron-vite` + pnpm Workspace Monorepo
- **前端框架与状态**：React 19 + TypeScript + Tailwind CSS + Radix/shadcn UI + Zustand
- **ComfyUI 风格画布**：`@xyflow/react` (v12+) + `@dagrejs/dagre` / `elkjs`（自动布局）
- **Codex 风格核心组件**：
  - Diff 查看器：`@monaco-editor/react`（DiffEditor）或 `@pierre/diffs`
  - 富文本与公式渲染：`react-markdown` + `remark-math` + `rehype-katex` + `shiki`（代码高亮）
  - 仿真图表：`echarts` / `recharts`
  - 可选辅助终端：`xterm.js` + `node-pty`
- **后端核心与存储**：
  - 协议客户端：JSON-RPC 2.0 Client（对接 `codex app-server`）+ `@agentclientprotocol/sdk`（对接 `agy acp`）
  - 本地数据库：`better-sqlite3` + Drizzle ORM
  - Git 管理：`simple-git`（Worktree 创建、Diff、Commit、Merge）

### 8.3 Monorepo 目录结构规划

```text
mul_agent/
├── PROJECT_PLAN.md                 # 本文档
├── package.json                    # pnpm workspace 根配置
├── pnpm-workspace.yaml
├── apps/
│   └── desktop/                    # Electron 桌面应用
│       ├── src/main/               # Electron 主进程（窗口、菜单、拉起本地 daemon）
│       ├── src/preload/            # 安全 IPC Bridge
│       └── src/renderer/           # React 前端
│           ├── features/
│           │   ├── sidebar/        # Codex 风格项目/Runs/Worktree 侧边栏
│           │   ├── canvas/         # ComfyUI 风格节点画布（自定义节点/彩色连线/断点）
│           │   ├── chat-dock/      # 右侧多 Agent 聊天小窗（Codex 上窗 + AGY 下窗/网格）
│           │   ├── diff-review/    # Codex 风格文件 Diff 审查与合并视图
│           │   └── mujoco-lab/     # MuJoCo 指标对比、曲线图、视频播放器
│           └── stores/             # Zustand 状态管理
├── packages/
│   ├── protocol/                   # 统一类型定义（UnifiedAgentEvent, WorkflowGraph, HandoffEnvelope）
│   ├── adapters/                   # 运行时适配器
│   │   ├── codex-app-server/       # OpenAI Codex app-server JSON-RPC 客户端
│   │   ├── agy-acp/                # Google Antigravity (agy acp & stream-json) 客户端
│   │   └── mujoco-runner/          # MuJoCo 本地/SSH 仿真执行与指标解析器
│   ├── engine/                     # 有环图工作流调度引擎、循环门控、断点与人工审批路由
│   ├── worktree/                   # Git Worktree 隔离、角色写锁、快照与合并管理
│   └── daemon/                     # 本地编排守护进程（WebSocket/HTTP API + SQLite 持久化）
└── templates/
    ├── workflows/
    │   └── mujoco-dual-agent-loop.simflow.json   # 默认 Astra+Neon+Carbon+MuJoCo 闭环模板
    └── mujoco_harness/
        └── simflow_eval.py         # 标准化 MuJoCo 指标采集与离屏渲染示例脚手架
```

---

## 9. 分阶段实施路线图（Roadmap）

坚持**“先跑通真实双协议连通，再快速做出可用 MVP，再闭环 MuJoCo 仿真，最后做高阶科研增强”**的稳健节奏：

### Phase 0：底层协议连通性 POC（预计 2–3 天）
- [ ] 验证本机 `codex app-server` 启动、`thread/start`、`turn/start`、流式 delta 与审批回调。
- [ ] 验证本机 `agy acp`（v1.5.17）启动、多进程会话隔离（Neon + Carbon）、模型/Effort 指定与 `stream-json` 结构化输出。
- [ ] 在 `packages/protocol` 与 `packages/adapters` 中完成 `UnifiedAgentEvent` 归一化与命令行双 Agent 接力 Demo（Codex 产出 `spec.md` → 自动唤醒 AGY Neon 在独立 Git Worktree 写代码）。

### Phase 1：基础框架 MVP — Codex 风格桌面壳 + 节点画布 + 右侧双小窗（预计 1–2 周）
- [ ] 搭建 Electron + React + Tailwind + `@xyflow/react` 桌面壳。
- [ ] 实现左侧 Codex 风格项目管理、Workflow Runs 列表与 Git Worktree 隔离创建/Diff 查看。
- [ ] 实现中间 ComfyUI 风格画布基础版：支持 `Goal -> Codex Architect -> AGY Neon -> AGY Carbon` 节点拖拽、彩色端口连线、实时状态灯、连线断点与 Handoff 查看/编辑。
- [ ] 实现右侧 **多 Agent 聊天小窗（默认上 Codex、下 AGY）**：流式输出、KaTeX 公式、可折叠 Thinking、工具调用卡片、内联审批按钮、随时人工插话与一键下发下游。

### Phase 2：V1 核心闭环 — MuJoCo 仿真评测节点与自动反馈迭代（预计 1–2 周）
- [ ] 实现 `MuJoCoSimNode` 与 `LoopGateNode`（有环反馈边执行、最大轮次与收敛条件判断、防死循环熔断）。
- [ ] 实现 `MuJoCo 实验` 中央标签页：跨轮次指标对比表、ECharts 曲线、离线 `rollout.mp4` 播放器、一键拉起本机 `mujoco.viewer`。
- [ ] 提供 `simflow_eval.py` 脚手架与标准 `metrics.json` 解析，将仿真误差与关键帧截图自动回流给 Codex（GPT-6.2 Astra Max）驱动下一轮优化。
- [ ] 完善 SQLite 历史持久化（关闭应用后重新打开可恢复历史 Run、节点状态、Agent 会话与仿真曲线）。

### Phase 3：V2 科研增强与生态扩展（持续迭代）
- [ ] **参数扫描（Parameter Sweep）**：一次提交多组控制参数并行跑 MuJoCo 仿真，生成热力图/Pareto 前沿给 Codex 分析。
- [ ] **MuJoCo MCP 一键托管**：在项目设置中一键启用本地 MuJoCo MCP Server，直接挂载给 AGY 与 Codex。
- [ ] **多 Worktree 并行分支节点**：支持 PC 端仿真（Neon-1）与 ESP32/ROS2 节点（Neon-2）并行开发后由 Carbon 审查合并。
- [ ] **远程 SSH 执行节点**：本地跑桌面 UI + Agent，远程实验室 GPU 服务器跑重型 MuJoCo / RL 训练任务。
- [ ] **自定义插件体系**：允许将常用工作流导出/分享，并支持扩展 Claude Code、OpenCode 等任意 ACP Agent。

---

## 10. 需求确认状态（Decisions & Open Items）

### 已确认锁定 ✅
- **桌面技术栈**：**Electron + React + TypeScript**（配合 `@xyflow/react`）
- **Agent 运行时**：**GPT-6.2 Astra Max** 走 **Codex**（`codex app-server`）；**Neon Extra High** 与 **Carbon High** 均走 **AGY**（`agy acp` / `stream-json`），且所有节点均支持在画布卡片/聊天栏随时切换模型与推理强度。
- **MuJoCo 运行环境**：本地 **Conda** 环境（`conda run -n <env>`）。
- **核心交互范式**：极简 Codex 中性风格、三栏两条垂直分界线 + 右侧上下水平分界线全可拖拽调宽/调高、画布支持拖拽平移缩放与自由移动节点、**“共享群聊共识（双向提问澄清）→ 一键启动工作流 → 独立执行小窗”** 双轨通信模式。

### 进入编码前最后确认项
1. **本机 `codex` CLI 可用性验证**：在 Phase 0 启动时确认终端 `codex` 登录态及 `codex app-server` 版本。
2. **默认流转粒度**：启动工作流后，默认是**连线交接前暂停确认（半自动）**，还是**跑完一轮仿真才停（自动闭环，中途随时可暂停）**？
3. **首个联调测试工程**：是否直接用你手头的某个 MuJoCo 场景作为首个端到端验证项目，还是先由框架生成一个标准示例场景跑通闭环？
