# SimFlow Studio

SimFlow Studio 是面向本地 Git 仓库的多 Agent 桌面工作台。

默认打开开发工作台。顶栏「工作流画布」进入固定图模式，可运行 MuJoCo 多种子实验、查看 Diff 和处理人工审批。点击「返回开发工作台」可切换回来。

## 开发工作台

在侧栏打开 Git 仓库或切换当前项目。侧栏只列出当前项目的开发任务，用加号新建任务。可将闲置项目从侧栏移除，在「已隐藏项目」中恢复后即可查看任务历史。团队设置可保存每位成员的 CLI、模型、能力与指令，以及项目的并发上限、验证命令和执行预算。输入目标后，Lead 可以直接改代码，也可以派发任务，为子任务设置依赖。

从任务列表或 Lead 的派发记录进入原执行会话。可直接回答问题或补充要求，查看消息投递回执、实际提交和验证结果。关闭标签后可随时从任务列表重新打开。候选通过验证和所需审查后，「交付与合入」自动展开，可在「查看改动」切换全部补丁或单个文件。可以导出为独立本地分支，也可以预检目标分支，再确认快进合入或创建合并提交。合入后会回收工作树，保留提交供复查。侧栏的删除按钮会清除该工作台的任务记录和产物。

在标签栏点击「＋」可打开项目群聊、任务列表和已有 Agent 会话。开工前可在群聊勾选参与者；成员在当前提交的只读快照内按团队并发上限分别发言，Lead 最后汇总。可查看流式输出或停止本轮讨论。点击「交给 Lead 执行」，核对执行目标，可勾选「合入前独立审查」后确认，系统会带上最近讨论创建开发任务。讨论记录按项目保存。

团队设置支持跨项目编队预设、仓库推荐的验证命令和各角色共用的项目约束。新工作台可选严格审批，使用 Codex 或沙箱 AGY 作为写成员。工具请求会检查目标路径。工作树内明确的读取和支持的只读命令可自动放行。需人工审批时，可允许一次、为可识别的相同请求授予会话权限，或拒绝并附上后续指令。

如需比较算法或性能，在团队设置启用「结构化评测」，填写命令、主指标名和优化方向。Lead 集成候选后以 `{"action":"run_eval"}` 结束回合。后台暂停 Lead 活动计时，在该提交的独立工作树及项目配置的 Conda 环境中运行评测，完成后自动继续会话。评测命令将下列格式的 `metrics.json` 和图片写入 `$SIMFLOW_OUT_DIR`。也支持仅包含数值指标的对象。

```json
{"metrics":{"loss":0.2},"artifacts":{"plots":["trend.png"],"keyframes":["frame.png"],"video":"rollout.mp4"}}
```

MuJoCo 模板的单个视频字段 `artifacts.video` 和多视频数组 `artifacts.videos` 均可使用。

「实验指标」按相同命令、环境、主指标和优化方向比较结果，显示趋势、最佳值和候选 SHA。可按轮次查看 Diff、导出分支、预览 PNG 或 MP4。工作台就绪后，可将有匹配验证及所需审查凭据的历史版本设为合入候选，再预检合入。升级前的评测记录仍可查看和导出。Lead 和架构师在后续回合收到最近十轮同配置结果和最佳值，支持图像输入的运行时还会收到图表和关键帧。

## 本机 Agent CLI

在桌面端打开「环境体检」查看本机 CLI 和可执行文件路径。SimFlow 会搜索 `PATH`、常见用户安装目录和 NVM 的 Node 安装目录。可以用 `SIMFLOW_AGENT_PATH` 添加其他目录，分隔符与系统 `PATH` 一致。终端也可以运行 `pnpm --filter @simflow/daemon start --list-agent-clis`。

Codex、AGY、Claude Code、Gemini CLI、OpenCode 2.x 和 Hermes Agent 已内置调用方式。Hermes 使用 `hermes-acp`，支持会话和取消指令。固定工作流中的 Claude Code、Gemini CLI 和 OpenCode 每轮启动一个非交互子进程，启用会话复用时由 SimFlow 传递最近两轮上下文。开发工作台为内置 Lead 接入 `workspace_control`，Codex 使用动态工具，其他内置 CLI 通过本机会话 MCP 连接。Gemini 和 OpenCode 担任 Lead 时使用 ACP。这些 CLI 沿用本机登录、供应商和默认模型配置，也可在节点上填写模型 ID。固定工作流启用角色只读审批策略时使用 Codex 或 AGY。开发工作台的只读子任务还可使用内置 Claude Code 或 Gemini CLI 的计划模式。

在仓库根目录运行 `pnpm probe:workspace-clis`，可用本机账号重跑 AGY Reviewer、Claude 和 Gemini 的 Lead / Reviewer 共五个真实会话。末尾加 `agy`、`claude` 或 `gemini` 可只测一个运行时。每例使用独立临时 Git 仓库和随机补丁标记，适用的会话还需调用 MCP `status` 并返回另一枚随机回执。输出为逐行 JSON，包含执行阶段、补丁读取、MCP 回执、Token usage 和工作树状态。缺失 usage 显示为 `null`。任一适用检查未通过时，命令返回非零退出码。

扫描会按已知命令名和常见的 Agent / ACP 命名识别候选。自定义命令可写入 `~/.simflow/agent-clis.json` 后重新扫描。设置了 `SIMFLOW_DATA_DIR` 时，配置文件随数据目录移动。也可以用 `SIMFLOW_AGENT_CLI_CONFIG` 指定文件路径。

```json
[
  {
    "id": "my-agent",
    "label": "My Agent",
    "command": "/absolute/path/to/my-agent",
    "args": ["run", "--prompt", "{prompt}"],
    "modelFlag": "--model"
  }
]
```

`command` 可填写命令名或可执行文件路径。`{prompt}` 作为完整的单个参数替换。CLI 从标准输入接收提示词时，设置 `"promptViaStdin": true` 并移除 `{prompt}`。CLI 应把最终回复写到标准输出，把诊断写到标准错误。`modelFlag` 可省略。默认使用 `--model=id`，需要两个独立参数的 CLI 可设置 `"modelFlagFormat": "separate"` 以传入 `--model id`。自定义条目也可以用内置 CLI 的同名 ID 覆盖其启动参数。

## 文档索引
- 产品功能规划：[PROJECT_PLAN.md](./PROJECT_PLAN.md)
- 具体工程实现与算法规范：[IMPLEMENTATION_SPEC.md](./IMPLEMENTATION_SPEC.md)
- 开发工作台交接方案：[MULTI_AGENT_WORKSPACE_PLAN.md](./MULTI_AGENT_WORKSPACE_PLAN.md)

## 快速启动

在 Node.js 22 环境安装依赖并启动桌面端。桌面端用系统 Node.js 运行后台和 SQLite。若从图形环境启动时找不到 Node，可通过 `SIMFLOW_NODE_PATH` 指定安装依赖时使用的 Node 可执行文件。


```bash
# 1. 安装依赖（已配置 pnpm onlyBuiltDependencies）
pnpm install

# 2. 在宿主机终端做一次 Phase 0 实机协议探测（读取本机 codex / agy 模型与 conda 环境）
pnpm run probe:phase0

# 3. 运行全量类型检查与 §10 验收测试
pnpm typecheck && pnpm test

# 4. 启动 Electron + React 桌面应用开发模式
pnpm dev

# 5. 构建桌面端产物
pnpm build
```
