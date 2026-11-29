# SimFlow Studio

SimFlow Studio 是用于 MuJoCo 仿真的本地多 Agent 桌面工作台。

- 在画布上为各个 Agent 节点选择本机 CLI 和模型。Codex 与 AGY 还支持从 CLI 读取思考强度。保存后从该节点的下一次发言或执行开始生效。
- 群聊消息对所有成员可见。在输入框中点名或点击成员按钮即可请求回复。普通消息只记入讨论。同一条消息点名多位成员或使用 `@全员` 时，成员会并行处理，完成后各自回复。达到等待时间时，群聊会提醒并继续等待。需要提前结束讨论时，可以点击「停止群聊等待」。
- Agent 默认使用当前用户的完全访问权限。项目或运行可显式选择角色只读策略，架构师和普通审查员在冻结快照中工作。运行分支的工作树承载开发改动，仿真节点在提交快照中运行。默认模板启动后自动交接。需要暂停确认时，可以在画布连线上开启断点。
- 主开发负责实现和修复代码，仅做改动相关的局部快检。默认工作流在代码审查通过后，由 MuJoCo 仿真节点执行完整评测。
- 每次闭环最多运行两轮，提前通过验收即可结束。最后一轮未通过时，群聊会交付已验证的最佳候选，或附上已有报告和失败诊断。

工作流使用节点的 `simCommand` 和仿真参数。MuJoCo 节点通过 `SIMFLOW_HOST_TIMEOUT_SECONDS` 向评估脚本提供宿主超时，脚本可以据此提前保存报告。`simConfigPath` 是兼容旧工作流的预留字段。

## 本机 Agent CLI

在 Agent 节点的属性中点击 **重新扫描本机 CLI** 查看检测结果和可执行文件路径。SimFlow 会搜索 `PATH`、常见用户安装目录和 NVM 的 Node 安装目录。可以用 `SIMFLOW_AGENT_PATH` 添加其他目录，分隔符与系统 `PATH` 一致。终端也可以运行 `pnpm --filter @simflow/daemon start --list-agent-clis`。

Codex、AGY、Claude Code、Gemini CLI、OpenCode 2.x 和 Hermes Agent 已内置调用方式。Hermes 使用 `hermes-acp`，支持会话和取消指令。Claude Code、Gemini CLI 和 OpenCode 每轮启动一个非交互子进程，启用会话复用时由 SimFlow 传递同一后台进程中的最近两轮上下文。这些 CLI 沿用本机登录、供应商和默认模型配置，也可在节点上填写模型 ID。启用角色只读和工具审批策略的运行使用 Codex 或 AGY。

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

`command` 可填写命令名或可执行文件路径。`{prompt}` 作为完整的单个参数替换。CLI 从标准输入接收提示词时，设置 `"promptViaStdin": true` 并移除 `{prompt}`。CLI 应把最终回复写到标准输出，把诊断写到标准错误。`modelFlag` 可省略。自定义条目也可以用内置 CLI 的同名 ID 覆盖其启动参数。

## 文档索引
- 产品功能规划：[PROJECT_PLAN.md](./PROJECT_PLAN.md)
- 具体工程实现与算法规范：[IMPLEMENTATION_SPEC.md](./IMPLEMENTATION_SPEC.md)

## 快速启动

在 Node.js 22 环境安装依赖并启动桌面端。桌面端用系统 Node.js 运行后台和 SQLite。若从图形环境启动时找不到 Node，可通过 `SIMFLOW_NODE_PATH` 指定安装依赖时使用的 Node 可执行文件。

内置工作流从选中 Git 仓库的 HEAD 创建独立工作树。仿真节点默认在冻结快照中运行 `scripts/eval_sim.py`，该脚本将本轮 `metrics.json` 写入 `--out-dir` 指定的目录。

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
