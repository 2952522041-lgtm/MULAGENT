# SimFlow Studio

SimFlow Studio 是面向本地 Git 仓库的多 Agent 桌面工作台。

## 从讨论到交付

打开本地 Git 仓库，在项目的团队设置中配置成员、CLI、模型、并发数和验证命令。在侧栏创建群聊频道，可以用 `@成员名` 单独点名，或让团队圆桌讨论，由 Lead 汇总。群聊与成员私聊使用当前提交的只读快照。点击群内成员可以单独讨论，再把确认的结论同步回原频道。

讨论可转交给 Swarm 或 Solo，也可从标签栏的 `+` 直接开工。Swarm 由 Lead 派发任务，分工图展示实际子任务、依赖和审查关系。点击节点预览或发指令，双击进入该成员的原会话。Solo 由选定成员在独立 Git Worktree 中按自然语言目标执行，可继续追问或审阅。

在成员会话的右侧选择文件并点击 Diff 行号，可将代码位置和评论一起投递给执行者。Solo 可运行项目验证、导出本地分支或预览合入。合入需要确认候选和目标分支版本。关闭标签只关闭视图，历史消息和任务保存在项目数据库中。

首次打开旧数据库时，后台备份原版本并升级至 v12。旧项目群聊归入各项目的「默认讨论」频道，保留消息历史，并按只读讨论能力迁移频道成员。

## 本机 Agent CLI

在桌面端打开「环境体检」查看本机 CLI 和可执行文件路径。SimFlow 会搜索 `PATH`、常见用户安装目录和 NVM 的 Node 安装目录。可以用 `SIMFLOW_AGENT_PATH` 添加其他目录，分隔符与系统 `PATH` 一致。终端也可以运行 `pnpm --filter @simflow/daemon start --list-agent-clis`。

Codex、AGY、Claude Code、Gemini CLI、OpenCode 2.x 和 Hermes Agent 已内置调用方式。Hermes 使用 `hermes-acp`，支持会话和取消指令。Swarm 中的 Codex Lead 通过动态工具派工，其他支持的 Lead 通过本地 MCP 会话派工。群聊中的 Codex、AGY、内置 Claude Code 和 Gemini CLI 以只读模式运行。普通自定义命令需在可写任务中使用。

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

## 运行与验证

使用 Node.js 22 和 pnpm 10。桌面端使用系统 Node.js 运行后台和 SQLite。图形环境可通过 `SIMFLOW_NODE_PATH` 指定 Node 可执行文件。

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm dev
```

在有图形会话的 Linux 上可运行 `node scripts/smoke-desktop.mjs` 验证构建产物，无显示设备时使用 `xvfb-run -a node scripts/smoke-desktop.mjs`。脚本创建临时 Git 仓库、Electron 配置与 SQLite 数据目录，并使用本地协议替身。指定 `SIMFLOW_SMOKE_SCREENSHOTS` 可保留验收截图。
