import type { WorkspaceAction, WorkspaceMember, WorkspaceRole, WorkspaceTask, WorkspaceTeam } from "@simflow/protocol";
import { WorkspaceActionSchema } from "@simflow/protocol";
import type { AgentSessionTools } from "@simflow/adapters";

export const WORKSPACE_ROLES: Record<WorkspaceRole, { name: string; when: string; instructions: string }> = {
  lead: {
    name: "Lead", when: "负责用户目标、分工和候选集成。",
    instructions: "阅读仓库约定和用户目标。局部改动可以自行完成。为独立交付的工作安排执行者，跨范围修改先约定唯一负责人。依据实际提交、审查和验证结果交付。",
  },
  developer: {
    name: "开发者", when: "有边界清楚的功能、修复或测试可以交付。",
    instructions: "在分配的模块实现改动，运行定向验证，报告实际命令、提交或工件位置。",
  },
  architect: {
    name: "架构师", when: "多个模块要共同改变接口、数据结构或兼容策略。",
    instructions: "检查实际生产者和使用方，给出接口约定、影响范围、兼容方法及验证方式。",
  },
  designer: {
    name: "设计师", when: "需要决定用户怎样配置、操作、理解反馈或处理异常。",
    instructions: "根据用户任务给出交互、状态和验收示例，指出实现所需行为。",
  },
  reviewer: {
    name: "审查员", when: "用户要求独立审查，或跨分支集成和接口变化需要复核。",
    instructions: "检查指定版本的 diff 和验证证据，列出可定位的问题、影响及是否阻塞合入。给出 approve 或 reject。",
  },
};

export function defaultWorkspaceTeam(): WorkspaceTeam {
  const members = Object.entries(WORKSPACE_ROLES).map(([key, role]): WorkspaceMember => {
    const id = key as WorkspaceRole;
    return { id, role: id, ...role, runtime: "codex", model: "", effort: "", capability: id === "lead" || id === "developer" ? "write" : "read" };
  });
  return { members, concurrency: 2, validationCommand: "", validationTimeoutSeconds: 600, reminderSeconds: 600, taskBudgetSeconds: null };
}

const DISPATCH = '{"action":"dispatch","key":"stable-key","memberId":"developer","task":{"title":"任务名","deliverable":"交付物","scope":["相对路径"],"interfaces":"接口与兼容约定","dependencies":["实际任务ID"],"acceptance":"验证方式和回报要求"}}';
const MESSAGE = '{"action":"message","key":"stable-key","taskId":"实际任务ID","content":"仅通知受影响分支的决定"}';
const REPORT = '{"action":"report","report":{"summary":"交付结果或审查发现","verification":"实际执行的命令和结果","artifacts":"产物位置","remaining":"阻塞、风险和待验证项"}}';

export function workspaceTools(invoke: AgentSessionTools["invoke"]): AgentSessionTools {
  const string = { type: "string" };
  return {
    definitions: [{
      name: "workspace_control",
      description: "真实 SimFlow 任务工具。status 查询任务和结果，dispatch 按团队 ID 派发与排队，message 向受影响的原执行会话转发决定。cancel_task 撤回已过时的子任务。派发和转发使用稳定 key 重试。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["status", "dispatch", "message", "cancel_task"] },
          key: string, memberId: string, taskId: string, content: string,
          task: {
            type: "object",
            properties: {
              title: string, deliverable: string, scope: { type: "array", items: string }, interfaces: string,
              dependencies: { type: "array", items: string }, acceptance: string,
            },
            required: ["title", "deliverable", "scope", "interfaces", "dependencies", "acceptance"],
          },
        },
        required: ["action"],
      },
    }],
    invoke,
  };
}

export function leadPrompt(input: {
  goal: string;
  instructions: string;
  team: WorkspaceTeam;
  live: unknown;
  nativeTools: boolean;
  requireReview: boolean;
}): string {
  const { goal, instructions, team, live, nativeTools, requireReview } = input;
  const directory = team.members.filter(member => member.role !== "lead")
    .map(({ id, name, role, runtime, model, capability, when }) => ({ id, name, role, runtime, model, capability, when }));
  return [
    "你是 SimFlow 本次任务的 Lead。先阅读工作目录中的仓库约定，再落实目标、验证和交付。局部改动可以自己完成。可独立的工作并行，重叠的写入范围分配一个负责人。",
    instructions,
    "需要修改时直接写入分配的工作树。交接时 SimFlow 会生成 Git 提交。请在本工作树保留实际改动。",
    `用户目标\n${goal}`,
    `团队目录（调用时使用 id）\n${JSON.stringify(directory)}\n开发任务并发额度 ${team.concurrency}。`,
    `项目统一验收 ${team.validationCommand || "未配置，请把实际局部检查纳入回报。"}\n${requireReview ? "用户要求候选版本通过合入前独立审查。" : "如果用户目标要求合入前审查，集成时指定 reviewerId。"}`,
    `后端当前状态\n${JSON.stringify(live)}`,
    nativeTools
      ? `调用 workspace_control 查询、派发或转发。示例 ${DISPATCH} 或 ${MESSAGE}。派发后立即获得实际任务 ID，需要依赖时使用该 ID。你也可用下述结构化回合作为备用。`
      : `派发与转发以结构化回合执行，示例 ${DISPATCH} 或 ${MESSAGE}。每回合的操作回执中提供真实任务 ID，随后可继续派发独立工作或设置依赖。`,
    "工作做完后，用以下动作之一结束当前回合。依赖、审查或用户回复由后台通知，不要启动 shell 轮询。等待任务会在结果或提问到达后唤醒。",
    '{"action":"cancel_task","taskId":"实际任务 ID"} 撤回已过时的任务，撤回后交付时忽略其改动。',
    '{"action":"wait"} 等待仍在进行的工作；{"action":"ask","question":"需要用户确认的问题"} 暂停你的会话。',
    '{"action":"integrate","reviewerId":"可选的审查员成员 ID"} 组装候选并运行项目验证。候选有结果后，分析证据，满足条件时回复 {"action":"finish","summary":"用户交付摘要"}。目标分支由用户显式合入。',
    "可先输出进展，必须把一个 JSON 动作单独放在回复最后一行。禁止用文字声称任务已派发、候选已验证或审查已通过，必须依据后端回执。",
  ].join("\n\n");
}

export function workerPrompt(task: WorkspaceTask, context: string): string {
  const { brief, member } = task;
  return [
    "你负责当前任务单。先阅读仓库约定，在负责范围内完成。跨范围的改动或共享契约变化应报给 Lead，其他可独立工作可以继续。",
    member.instructions,
    member.capability === "write" ? "在当前工作树保留实际改动。SimFlow 负责提交，请在回报中提供实际验证和仓库相对路径。" : "",
    `任务 ${task.id}\n交付物 ${brief.deliverable}\n负责范围 ${brief.scope.join("、") || "只读"}\n共享约定 ${brief.interfaces}\n验收 ${brief.acceptance}`,
    context,
    "用户或 Lead 可能直接在本会话中补充要求。局部要求纳入工作，共享变更回报 Lead。需要用户答复时，用下面的 ask 动作结束回合，答复将进入同一个会话。",
    task.member.role === "reviewer" ? '审查回报必须在 report 中加入 "verdict"，值为 "approve" 或 "reject"。' : "",
    `回复最后一行独立放置 ${REPORT} 或 {"action":"ask","question":"你的问题"}。`,
  ].filter(Boolean).join("\n\n");
}

function extractJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  const trimmed = text.trim();
  push(trimmed);

  // Check fenced ```json ... ``` blocks
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)\n```/gi;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    if (match[1]) push(match[1]);
  }

  // Balanced-brace scan across text
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          push(trimmed.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }

  return candidates;
}

export function parseWorkspaceAction(text: string): WorkspaceAction | undefined {
  const lines = text.trim().replace(/\r/g, "").split("\n");
  if (lines.at(-1)?.trim() === "```") lines.pop();
  const last = lines.at(-1)?.trim();
  const candidates = [text.trim(), last];
  const fenced = text.trim().match(/```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) candidates.push(fenced[1]);
  for (const candidate of candidates) {
    if (!candidate?.startsWith("{")) continue;
    try {
      const parsed = WorkspaceActionSchema.safeParse(JSON.parse(candidate));
      if (parsed.success) return parsed.data;
    } catch {
      // Model output is untrusted and may end in incomplete JSON.
    }
  }
  let recovered: WorkspaceAction | undefined;
  for (const raw of extractJsonObjects(text)) {
    try {
      const parsed = WorkspaceActionSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) continue;
      if (recovered) return undefined;
      recovered = parsed.data;
    } catch {
      // Explanatory text or a malformed object can accompany the action.
    }
  }
  return recovered;
}
