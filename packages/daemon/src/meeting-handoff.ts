import type { MeetingDmMessage, MeetingMessage, WorkspaceMember } from "@simflow/protocol";

const sections = [
  { title: "Lead 总结", budget: 2000, count: 2 },
  { title: "已确认的私聊结论", budget: 1600, count: 3 },
  { title: "用户补充", budget: 2000, count: 5 },
  { title: "分歧与待定事项", budget: 2000, count: 5 },
  { title: "成员主要观点", budget: 2600, count: 8 },
];
const dissent = /分歧|取舍|异议|风险|阻塞|待定|尚未|不同意|不建议|反对|trade.?off|disagree|risk|blocker/i;
const decision = /共识|结论|决定|验收|约束|必须|下一步|建议|同意|consensus|decision|require|next step/i;
const syncPrefix = /^来自与 (.+?) 的 1v1 讨论结论\s*\n+/;
const fingerprint = (s: string) => s.trim().replace(/\s+/gu, " ");
interface Point { body: string; names: Set<string>; section: number; time: number }

function excerpt(body: string, max: number) {
  if (body.length <= max) return body;
  // Pick whole statements, including dissent near the end of a long reply.
  const sentences = body.split(/\n+|(?<=[。！？；])|(?<=[.!?;])\s+/u).map(text => text.trim()).filter(Boolean);
  const ranked = sentences.map((text, index) => ({ text, index, weight: dissent.test(text) ? 2 : decision.test(text) ? 1 : 0 }))
    .sort((a, b) => b.weight - a.weight || a.index - b.index);
  const chosen = [];
  let remaining = max;
  for (const item of ranked) {
    if (item.text.length + 1 > remaining) continue;
    chosen.push(item);
    remaining -= item.text.length + 1;
  }
  if (chosen.some(item => !/^(?:`{3,}|~{3,})[\w+-]*$/.test(item.text))) {
    return chosen.sort((a, b) => a.index - b.index).map(item => item.text).join("\n");
  }
  // Retain evidence when no complete statement (or only its code fences) fits.
  if (max < 2) return "";
  const fence = /^(`{3,}|~{3,})/.exec(body)?.[1];
  const suffix = fence && max > fence.length + 3 ? "…\n" + fence : "…";
  return body.slice(0, max - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
}

export function executionBrief(goal: string, team: WorkspaceMember[], channel: MeetingMessage[], dm: MeetingDmMessage[] = [], privateMember?: string) {
  const points = new Map<string, Point>();
  const goalKey = fingerprint(goal.replace(syncPrefix, ""));
  function add(message: MeetingMessage | MeetingDmMessage, inDm: boolean) {
    const { kind, author, time } = message;
    let body = message.text.trim();
    if (!body || !["agent", "user", "system", "synced"].includes(kind)) return;
    const synced = kind === "system" ? syncPrefix.exec(body) : undefined;
    const source = inDm ? "私聊" : dm.length ? "频道" : "";
    let name = source ? `${author}（${source}）` : author;
    let section: number;
    if (synced || kind === "synced") {
      section = 1;
      if (synced) body = body.slice(synced[0].length).trim();
      name = synced?.[1] ?? privateMember ?? author;
    } else if (kind === "user" || kind === "system") section = 2;
    else {
      const member = "memberId" in message ? team.find(m => m.id === message.memberId) : team.find(m => m.name === author);
      const role = "role" in message && message.role ? message.role : member?.role;
      section = role === "lead" ? 0 : dissent.test(body) ? 3 : 4;
    }
    const key = fingerprint(body);
    if (!key || key === goalKey) return;
    const existing = points.get(key);
    if (!existing || section < existing.section) points.set(key, { body, section, names: new Set([name]), time });
    else if (section === existing.section) { existing.names.add(name); existing.time = Math.max(existing.time, time); }
  }
  for (const message of channel) add(message, false);
  for (const message of dm) add(message, true);

  const result: string[] = [];
  for (const [section, { title, budget, count }] of sections.entries()) {
    const pool = [...points.values()].filter(point => point.section === section).sort((a, b) => b.time - a.time);
    const lines: string[] = [];
    let remaining = budget;
    for (const point of pool) {
      if (lines.length === count || remaining < 32) break;
      const label = [...point.names].join("、");
      const body = excerpt(point.body, Math.min(section === 0 ? 1500 : 850, remaining - label.length - 6));
      if (!body) continue;
      const line = `- ${label}：${body}`;
      lines.push(line); remaining -= line.length + 1;
    }
    if (lines.length) result.push([title, ...lines].join("\n"));
  }
  return result.join("\n\n");
}
