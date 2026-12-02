import type { AgentRuntimeAdapter } from "@simflow/adapters";
import { supportsReadOnlyDiscussion } from "@simflow/protocol";
import type { MeetingLiveSpeaker, UnifiedAgentEvent, WorkspaceMember } from "@simflow/protocol";
import type { AgentRegistry } from "./agent-registry.js";
import { AgentTurnRunner } from "./agent-turn.js";

export interface MeetingCursor { discussion: number; channel: number }
interface Session {
  adapter: AgentRuntimeAdapter; id: string; epoch: number; cwd: string; channelId?: string; config: string; cursor: MeetingCursor;
}

export function readOnlyMember(member: WorkspaceMember) {
  if (!supportsReadOnlyDiscussion(member.runtime)) throw new Error(`${member.name} 的 CLI 不支持只读讨论`);
  return member;
}

function updateLive(live: MeetingLiveSpeaker, event: UnifiedAgentEvent) {
  switch (event.type) {
    case "text_delta":
      live.text = (live.text + event.text).slice(0, 120000);
      live.status = "正在发言…";
      break;
    case "thinking_delta":
      live.thinking = ((live.thinking ?? "") + event.text).slice(0, 64000);
      live.status = "正在思考…";
      break;
    case "tool_call_start":
      live.toolCalls ??= [];
      live.toolCalls.push({ id: event.callId, name: event.toolName, summary: JSON.stringify(event.args).slice(0, 2000) });
      live.status = /(?:read|search|grep|glob|list)/i.test(event.toolName) ? "正在查看代码…" : "正在使用工具…";
      break;
    case "tool_call_end": {
      const tools = live.toolCalls ??= [];
      const call = tools.find(t => t.id === event.callId);
      if (call) { call.ok = event.ok; call.summary = [call.summary, event.outputSummary].filter(Boolean).join("\n").slice(0, 4000); }
      else tools.push({ id: event.callId, name: event.callId, ok: event.ok, summary: event.outputSummary.slice(0, 2000) });
      live.status = "正在整理结果…";
      break;
    }
    default: return false;
  }
  return true;
}

export class MeetingTurns {
  private readonly sessions = new Map<string, Session>();
  constructor(private readonly registry: AgentRegistry, private readonly readOnlyAgy?: AgentRuntimeAdapter) {}

  retire(cwd: string) {
    for (const [key, session] of this.sessions) if (session.cwd === cwd) this.sessions.delete(key);
  }

  forgetChannel(channelId: string) {
    for (const [key, session] of this.sessions) if (session.channelId === channelId) this.sessions.delete(key);
  }

  async run(scope: { key: string; channelId?: string; conversation: number }, member: WorkspaceMember, cwd: string, signal: AbortSignal, live: MeetingLiveSpeaker,
    prompt: (cursor: MeetingCursor) => { text: string; cursor: MeetingCursor }, output: () => void) {
    readOnlyMember(member);
    const adapter = member.runtime === "agy" ? this.readOnlyAgy : member.runtime === "cli:gemini"
      ? this.registry.workspaceLead(member.runtime, true) : this.registry.get(member.runtime);
    if (!adapter) throw new Error("当前 CLI 尚未配置只读讨论模式");
    await adapter.start();
    signal.throwIfAborted();
    const key = JSON.stringify([scope.key, member.id]);
    const cached = this.sessions.get(key);
    this.sessions.delete(key); // An interjection can start before the CLI confirms cancellation.
    const config = JSON.stringify([member, scope.conversation]);
    const previous = cached?.cwd === cwd && cached.config === config && cached.adapter === adapter && cached.epoch === adapter.connectionEpoch ? cached : undefined;
    const id = previous?.id ?? await adapter.createSession({
      cwd, sandboxMode: "read-only", approvalPolicy: "never", mode: "plan",
      model: member.model || undefined, effort: member.effort || undefined,
    });
    signal.throwIfAborted();
    const next = prompt(previous?.cursor ?? { discussion: 0, channel: 0 });
    const reply = await new AgentTurnRunner().runTurn({ adapter, sessionId: id, signal, readOnlyDiscussion: true, readOnlyRoot: cwd,
      onEvent(event) { if (!signal.aborted && updateLive(live, event)) output(); },
    }, next.text, member.model || undefined, member.effort || undefined);
    signal.throwIfAborted();
    if (!reply.finalText.trim()) throw new Error("讨论未收到完整回复");
    this.sessions.set(key, { adapter, id, epoch: adapter.connectionEpoch, cwd, channelId: scope.channelId, config, cursor: next.cursor });
    return { text: reply.finalText, model: adapter.getSessionModel?.(id)?.model ?? (member.model || undefined), toolCalls: live.toolCalls };
  }
}
