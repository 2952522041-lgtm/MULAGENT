import type { EdgeKind, NodeRole, NodeType, PortType, WorkflowNodeSpec } from "@simflow/protocol";

export type NodeCategoryId = "agent" | "sim" | "control";

export interface BuiltinNodeTemplate {
  role: NodeRole;
  defaultType: NodeType;
  category: NodeCategoryId;
  title: string;
  shortTag: string;
  description: string;
  defaultInstructionsHint: string;
  accent: string;
  accentBg: string;
  primaryPort: PortType;
}

export const NODE_CATEGORIES: Array<{ id: NodeCategoryId; label: string; hint: string }> = [
  { id: "agent", label: "Agent 协作节点", hint: "绑定本机 Codex / AGY CLI" },
  { id: "sim", label: "仿真与校验", hint: "冻结快照运行物理仿真或命令门禁" },
  { id: "control", label: "流程控制", hint: "审批、条件分流与循环早停" },
];

export const BUILTIN_NODE_CATALOG: BuiltinNodeTemplate[] = [
  {
    role: "architect",
    defaultType: "agent.codex",
    category: "agent",
    title: "主架构师",
    shortTag: "架构师",
    description: "数学推导、控制律设计与接口规范，产出 spec.md",
    defaultInstructionsHint: "结合目标、源码与仿真报告产出可执行技术方案（spec.md）",
    accent: "#a78bfa",
    accentBg: "rgba(167, 139, 250, 0.14)",
    primaryPort: "spec",
  },
  {
    role: "lead_dev",
    defaultType: "agent.agy",
    category: "agent",
    title: "主开发",
    shortTag: "主开发",
    description: "在运行工作树实现代码并做局部快检，由工作流提交快照",
    defaultInstructionsHint: "只做改动相关的定向测试或短时冒烟验证，完整仿真交给仿真节点",
    accent: "#60a5fa",
    accentBg: "rgba(96, 165, 250, 0.14)",
    primaryPort: "worktree",
  },
  {
    role: "reviewer",
    defaultType: "agent.agy",
    category: "agent",
    title: "审查员",
    shortTag: "审查员",
    description: "审查代码 Diff 与数值边界，输出通过或打回结论",
    defaultInstructionsHint: "审查代码改动并输出结构化 JSON 结论，决定放行或打回修改",
    accent: "#34d399",
    accentBg: "rgba(52, 211, 153, 0.14)",
    primaryPort: "review",
  },
  {
    role: "advisor",
    defaultType: "agent.codex",
    category: "agent",
    title: "答疑助手",
    shortTag: "答疑",
    description: "独立只读顾问，结合源码、群聊与实验记录随时答疑",
    defaultInstructionsHint: "根据项目源码、群聊、运行记录和仿真结果回答问题",
    accent: "#2dd4bf",
    accentBg: "rgba(45, 212, 191, 0.14)",
    primaryPort: "control",
  },
  {
    role: "watchdog",
    defaultType: "agent.codex",
    category: "agent",
    title: "仿真监察员",
    shortTag: "监察员",
    description: "独立旁置巡检 AI，仿真满 5 分钟自动检查进程、心跳与画面，识别卡死/打转并中止回流架构师",
    defaultInstructionsHint: "结合进程状态、实时日志、心跳轨迹和画面快照判断仿真是否卡死或原地打转，必要时中止并回流架构师",
    accent: "#fb7185",
    accentBg: "rgba(251, 113, 133, 0.14)",
    primaryPort: "control",
  },
  {
    role: "custom",
    defaultType: "agent.codex",
    category: "agent",
    title: "自定义 Agent",
    shortTag: "自定义",
    description: "通用可编程 Agent 节点，可自由定义职责与模型",
    defaultInstructionsHint: "根据上游输入与群聊上下文执行自定义职责并交接给下游",
    accent: "#5b8cff",
    accentBg: "rgba(91, 140, 255, 0.14)",
    primaryPort: "worktree",
  },
  {
    role: "check",
    defaultType: "check.shell",
    category: "sim",
    title: "编译与单测门禁",
    shortTag: "命令门禁",
    description: "在冻结快照运行 pytest / cmake / colcon build 等检查，失败可打回修复",
    defaultInstructionsHint: "执行确定性编译、Lint 或单元测试命令并输出校验报告",
    accent: "#38bdf8",
    accentBg: "rgba(56, 189, 248, 0.14)",
    primaryPort: "check_report",
  },
  {
    role: "sim",
    defaultType: "sim.mujoco",
    category: "sim",
    title: "MuJoCo 仿真实验",
    shortTag: "仿真",
    description: "在冻结快照与指定 Conda 环境中运行物理仿真并采集指标",
    defaultInstructionsHint: "运行仿真评测脚本，输出 metrics.json、曲线图与关键帧",
    accent: "#fbbf24",
    accentBg: "rgba(251, 191, 36, 0.14)",
    primaryPort: "sim_report",
  },
  {
    role: "human_gate",
    defaultType: "control.human_gate",
    category: "control",
    title: "人工审批卡点",
    shortTag: "人工审批",
    description: "暂停工作流等待人工核对并填写批注，支持通过放行、打回修改或中止",
    defaultInstructionsHint: "等待人工查看上游产物并给出放行、打回或中止决策",
    accent: "#f472b6",
    accentBg: "rgba(244, 114, 182, 0.14)",
    primaryPort: "control",
  },
  {
    role: "router",
    defaultType: "control.router",
    category: "control",
    title: "条件路由分流",
    shortTag: "条件路由",
    description: "按安全 AST 表达式将执行流分发到不同分支，无条件连线作为默认分支",
    defaultInstructionsHint: "根据上游报告、审查或门禁状态路由至匹配分支",
    accent: "#818cf8",
    accentBg: "rgba(129, 140, 248, 0.14)",
    primaryPort: "control",
  },
  {
    role: "join",
    defaultType: "control.join",
    category: "control",
    title: "并行汇合",
    shortTag: "汇合",
    description: "汇聚多条并行分支的检查/审查结果，按 all 或 any 策略合并信封后仅触发下游一次",
    defaultInstructionsHint: "归并多路并行分支输出后再触发下游节点",
    accent: "#22d3ee",
    accentBg: "rgba(34, 211, 238, 0.14)",
    primaryPort: "control",
  },
  {
    role: "gate",
    defaultType: "control.loop_gate",
    category: "control",
    title: "收敛判定",
    shortTag: "门控",
    description: "校验仿真通过表达式，控制达标放行、迭代回流与早停熔断",
    defaultInstructionsHint: "依据主指标与通过表达式决定结束审阅或触发下一轮迭代",
    accent: "#f59e0b",
    accentBg: "rgba(245, 158, 11, 0.14)",
    primaryPort: "control",
  },
];

export const AGENT_ROLE_OPTIONS: Array<{ value: NodeRole; label: string }> = [
  { value: "architect", label: "主架构师（产出 spec.md）" },
  { value: "lead_dev", label: "主开发（工作树实现）" },
  { value: "reviewer", label: "审查员（JSON 审查结论）" },
  { value: "advisor", label: "答疑助手（独立伴随问答）" },
  { value: "watchdog", label: "仿真监察员（独立伴随巡检）" },
  { value: "custom", label: "自定义 Agent（通用任务）" },
];

export const PORT_META: Record<PortType, { label: string; color: string }> = {
  goal: { label: "目标", color: "#94a3b8" },
  spec: { label: "方案 spec", color: "#a78bfa" },
  worktree: { label: "代码 worktree", color: "#60a5fa" },
  review: { label: "审查 review", color: "#34d399" },
  check_report: { label: "校验报告", color: "#38bdf8" },
  sim_report: { label: "仿真报告", color: "#fbbf24" },
  control: { label: "控制信号", color: "#f59e0b" },
};

export const EDGE_KIND_META: Record<EdgeKind, { label: string; shortLabel: string; color: string; hint: string }> = {
  forward: {
    label: "向下游交接",
    shortLabel: "前向",
    color: "#5b8cff",
    hint: "正常沿工作流向前推进",
  },
  review_retry: {
    label: "审查打回",
    shortLabel: "打回",
    color: "#34d399",
    hint: "不增加仿真轮次，仅递增本轮审查重试计数",
  },
  iteration_feedback: {
    label: "下一轮迭代",
    shortLabel: "回流",
    color: "#fbbf24",
    hint: "开启下一轮仿真迭代并重置审查重试次数",
  },
};

const ROLE_MAP = new Map<NodeRole, BuiltinNodeTemplate>(BUILTIN_NODE_CATALOG.map((item) => [item.role, item]));

export function getRoleTemplate(role?: string): BuiltinNodeTemplate {
  return ROLE_MAP.get(role as NodeRole) ?? ROLE_MAP.get("custom")!;
}

export function getNodeTemplate(spec: Pick<WorkflowNodeSpec, "role" | "type">): BuiltinNodeTemplate {
  if (spec.type === "check.shell") return ROLE_MAP.get("check")!;
  if (spec.type === "sim.mujoco") return ROLE_MAP.get("sim")!;
  if (spec.type === "control.human_gate") return ROLE_MAP.get("human_gate")!;
  if (spec.type === "control.router") return ROLE_MAP.get("router")!;
  if (spec.type === "control.join") return ROLE_MAP.get("join")!;
  if (spec.type === "control.loop_gate") return ROLE_MAP.get("gate")!;
  return getRoleTemplate(spec.role);
}
