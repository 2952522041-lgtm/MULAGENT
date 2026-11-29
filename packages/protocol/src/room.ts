import { agentRuntimeForNode, type WorkflowNodeSpec } from "./types.js";

const roleNames: Record<string, string> = {
  advisor: "答疑",
  watchdog: "监察员",
  architect: "架构师",
  lead_dev: "主开发",
  reviewer: "审查员",
};
const historicalNames: Record<string, string> = { architect: "codex", lead_dev: "neon", reviewer: "carbon" };
const everyone = ["all", "全员", "所有人"];

export function isCompanionRole(role: string): boolean {
  return role === "advisor" || role === "watchdog";
}

export function agentName(node: WorkflowNodeSpec): string {
  return node.label.replace(/^(Codex|AGY)\s*·\s*/i, "").trim() || roleNames[node.role] || node.id;
}

/** Persisted room rows before configurable runtimes used codex/neon/carbon as role IDs. */
export function roomMember(nodes: WorkflowNodeSpec[], name: string): WorkflowNodeSpec | undefined {
  const agents = nodes.filter((n) => n.type.startsWith("agent."));
  return agents.find((n) => n.id === name) ?? agents.find((n) => historicalNames[n.role] === name);
}

/** A post is public even when its list of requested speakers is empty. */
export function mentionedAgents(nodes: WorkflowNodeSpec[], content: string, target?: string): string[] {
  const agents = nodes.filter((n) => n.type.startsWith("agent."));
  const recipients = new Set<string>();
  const names = new Map<string, Set<string>>();
  for (const node of agents) {
    const model = node.config.model ?? "";
    const base = model.replace(/-(?:extra-high|xhigh|high|medium|low|max|ultra)$/i, "");
    const legacyModel = base === "neon" || base === "carbon" ? `gemini-4-${base}` : base;
    const family = model.match(/(?:^|-)(neon|carbon)(?:-|$)/i)?.[1];
    const runtime = agentRuntimeForNode(node);
    for (const alias of [node.id, agentName(node), roleNames[node.role], node.role, runtime?.replace(/^cli:/, ""), model, legacyModel, family]) {
      if (!alias) continue;
      const key = alias.toLowerCase();
      const members = names.get(key) ?? new Set<string>();
      members.add(node.id);
      names.set(key, members);
    }
  }

  const aliases = [...names.keys(), ...everyone].sort((a, b) => b.length - a.length);
  for (const match of content.matchAll(/(?<![\w.@])@(?=[\p{L}\p{N}_-])/gu)) {
    const rest = content.slice(match.index! + 1).toLowerCase();
    const alias = aliases.find((name) => {
      if (!rest.startsWith(name)) return false;
      const tail = rest.slice(name.length);
      return /^\p{Script=Han}/u.test(tail) || !/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(tail);
    });
    if (!alias) throw new Error(`找不到群聊成员 @${rest.split(/\s/u, 1)[0]}`);
    if (everyone.includes(alias)) {
      for (const agent of agents) {
        if (agent.role !== "watchdog") recipients.add(agent.id);
      }
      continue;
    }
    const exact = agents.find((n) => n.id.toLowerCase() === alias);
    const matches = exact ? new Set([exact.id]) : names.get(alias)!;
    if (matches.size > 1) throw new Error(`多位成员使用“${alias}”，请通过成员按钮或 @节点ID 点名`);
    for (const id of matches) recipients.add(id);
  }
  if (!recipients.size && target) {
    if (everyone.includes(target)) return agents.filter((n) => n.role !== "watchdog").map((n) => n.id);
    const member = roomMember(agents, target);
    if (!member) throw new Error(`找不到群聊成员 @${target}`);
    recipients.add(member.id);
  }
  return [...recipients];
}
