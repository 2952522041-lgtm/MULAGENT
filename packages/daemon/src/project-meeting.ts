import { routedMeetingMentions } from "@simflow/protocol";
import { createHash, randomUUID } from "node:crypto";
import type { AgentRuntimeAdapter } from "@simflow/adapters";
import type { SimFlowStore, ProjectRow } from "@simflow/db";
import type { MeetingChannel, MeetingDmScope, MeetingLiveSpeaker, RpcParams, WorkspaceDetails, WorkspaceMember, WorkspaceTeam } from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";
import type { AgentRegistry } from "./agent-registry.js";
import { executionBrief } from "./meeting-handoff.js";
import { MeetingSnapshots } from "./meeting-snapshots.js";
import { MeetingTurns, readOnlyMember } from "./meeting-turns.js";

type Scope = { projectId: string; channelId?: string; memberId?: string };
type Transcript = { seq: number; author: string; text: string; kind: string };
interface Discussion {
  scope: Scope; round: number; startedAt: number; active: Map<string, MeetingLiveSpeaker>;
  abort: AbortController; done: Promise<void>; timer?: ReturnType<typeof setTimeout>;
}
const keyOf = (s: Scope) => JSON.stringify([s.projectId, s.channelId, s.memberId]);
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);
const signature = (...params: unknown[]) => createHash("sha256").update(JSON.stringify(params)).digest("hex");
const ok = { ok: true };
const lastSeq = (messages: Transcript[]) => messages.at(-1)?.seq ?? 0;
function recent<T extends Transcript>(messages: T[]) {
  const last = messages.map(m => m.kind).lastIndexOf("handoff");
  return messages.slice(last + 1);
}
function transcript(messages: Transcript[], since = 0) {
  return messages.filter(m => m.seq > since && !["error", "handoff"].includes(m.kind)).map(m => `${m.author} › ${m.text}`).join("\n\n");
}

function checkRetry(row: { kind: string; text: string; requestHash?: string } | undefined, kind: string, text: string, hash: string) {
  if (!row) return false;
  if (row.kind !== kind || row.text !== text || row.requestHash && row.requestHash !== hash) throw new Error("该请求 ID 已用于不同的操作");
  return true;
}

export class ProjectMeetingService {
  private readonly current = new Map<string, Discussion>();
  private readonly jobs = new Set<Discussion>();
  private readonly turns: MeetingTurns;
  private readonly snapshots: MeetingSnapshots;

  constructor(private readonly store: SimFlowStore, worktrees: WorktreeManager, dataDir: string,
    registry: AgentRegistry, readOnlyAgy: AgentRuntimeAdapter | undefined,
    private readonly project: (id: string) => ProjectRow, private readonly team: (id: string) => WorkspaceTeam,
    private readonly start: (input: RpcParams<"workspace/start">) => WorkspaceDetails,
    private readonly state: (id: string) => WorkspaceDetails, private readonly broadcast: (event: Record<string, unknown>) => void) {
    this.turns = new MeetingTurns(registry, readOnlyAgy);
    this.snapshots = new MeetingSnapshots(worktrees, dataDir, cwd => this.turns.retire(cwd));
  }

  private get db() { return this.store.meetings; }
  private channel(id: string) {
    const channel = this.db.channel(id);
    if (!channel) throw new Error("频道不存在或已删除");
    return channel;
  }
  private scope(channel: MeetingChannel) { return { projectId: channel.projectId, channelId: channel.id }; }
  private changed(scope: Scope) {
    const { projectId, channelId, memberId } = scope;
    if (memberId) this.broadcast({ type: "meeting_dm_changed", projectId, channelId: channelId ?? null, memberId });
    else {
      this.broadcast({ type: "meeting_changed", projectId, channelId });
      this.broadcast({ type: "meeting_channels_changed", projectId, channelId });
    }
  }
  private checkMembers(projectId: string, ids: string[]) {
    if (!ids.length) throw new Error("请先在频道设置中添加支持只读讨论的成员");
    const team = this.team(projectId);
    return [...new Set(ids)].map(id => {
      const member = team.members.find(m => m.id === id);
      if (!member) throw new Error(`成员 ${id} 已变更，请更新频道成员`);
      return readOnlyMember(member);
    });
  }
  channels(projectId: string) {
    this.project(projectId);
    return this.db.channels(projectId).map(channel => {
      const job = this.current.get(keyOf(this.scope(channel)));
      return { ...channel, running: !!job, currentSpeaker: job ? [...job.active.values()].map(s => s.speaker).join("、") || "准备讨论" : null };
    });
  }
  createChannel({ projectId, name, memberIds, maxRounds }: RpcParams<"meeting/createChannel">) {
    const members = this.checkMembers(projectId, memberIds);
    const now = Date.now();
    const channel = this.db.saveChannel({ projectId, name, memberIds: members.map(m => m.id), maxRounds: maxRounds ?? 3,
      id: randomUUID(), createdAt: now, updatedAt: now });
    this.changed(this.scope(channel));
    return channel;
  }
  updateChannel(input: RpcParams<"meeting/updateChannel">) {
    const previous = this.channel(input.channelId);
    const memberIds = input.memberIds ? this.checkMembers(previous.projectId, input.memberIds).map(m => m.id) : previous.memberIds;
    if (input.maxRounds !== undefined || input.memberIds) this.stopScope(this.scope(previous));
    if (input.memberIds) {
      for (const job of this.current.values()) if (job.scope.channelId === previous.id && job.scope.memberId && !memberIds.includes(job.scope.memberId)) this.stopScope(job.scope);
    }
    const channel = this.db.saveChannel({ ...previous, memberIds, name: input.name ?? previous.name,
      maxRounds: input.maxRounds ?? previous.maxRounds, updatedAt: Date.now() });
    this.changed(this.scope(channel));
    return channel;
  }
  deleteChannel(id: string) {
    const channel = this.channel(id);
    for (const job of this.current.values()) if (job.scope.channelId === id) this.stopScope(job.scope);
    this.turns.forgetChannel(id);
    this.db.deleteChannel(id);
    this.changed(this.scope(channel));
    return ok;
  }
  meetingState(channelId: string) {
    const channel = this.channel(channelId);
    const job = this.current.get(keyOf(this.scope(channel)));
    return { channel, messages: this.db.messages(channelId), running: !!job, currentRound: job?.round ?? 0,
      maxRounds: channel.maxRounds, activeSpeakers: job ? [...job.active.values()] : [] };
  }

  private stopScope(scope: Scope) {
    const key = keyOf(scope);
    const job = this.current.get(key);
    if (!job) return;
    this.current.delete(key);
    clearTimeout(job.timer);
    job.abort.abort(new Error("本轮讨论已停止"));
    this.changed(scope);
  }
  stop(channelId: string) { this.stopScope(this.scope(this.channel(channelId))); return ok; }
  async close() {
    for (const job of this.current.values()) this.stopScope(job.scope);
    await Promise.allSettled([...this.jobs].map(job => job.done));
    await this.snapshots.close();
  }

  private launch(scope: Scope, run: (job: Discussion, cwd: string) => Promise<void>, onError: (text: string) => void) {
    this.stopScope(scope);
    const key = keyOf(scope);
    const job: Discussion = { scope, round: 1, startedAt: Date.now(), active: new Map(), abort: new AbortController(), done: Promise.resolve() };
    this.current.set(key, job);
    this.jobs.add(job);
    this.changed(scope);
    job.done = (async () => {
      const snapshot = await this.snapshots.acquire(scope.projectId, this.project(scope.projectId).repo_path);
      try { job.abort.signal.throwIfAborted(); await run(job, snapshot.cwd); }
      finally { await snapshot.release(); }
    })().catch(error => { if (!job.abort.signal.aborted) onError(errorText(error)); }).finally(() => {
      clearTimeout(job.timer);
      this.jobs.delete(job);
      if (this.current.get(key) === job) { this.current.delete(key); this.changed(scope); }
    });
  }

  private output(job: Discussion) {
    if (job.timer || job.abort.signal.aborted) return;
    job.timer = setTimeout(() => {
      job.timer = undefined;
      if (job.abort.signal.aborted) return;
      const { projectId, memberId, channelId } = job.scope;
      const speakers = [...job.active.values()];
      if (memberId) this.broadcast({ type: "meeting_dm_output", projectId, channelId: channelId ?? null, memberId, live: speakers[0] ?? null });
      else this.broadcast({ type: "meeting_output", projectId, channelId, activeSpeakers: speakers, currentRound: job.round });
    }, 75);
  }

  private async speak(job: Discussion, cwd: string, member: WorkspaceMember, conversation: number,
    prompt: Parameters<MeetingTurns["run"]>[5]) {
    const signal = job.abort.signal;
    signal.throwIfAborted();
    const live: MeetingLiveSpeaker = { memberId: member.id, speaker: member.name, role: member.role, text: "", status: "正在准备发言…" };
    job.active.set(member.id, live);
    this.changed(job.scope);
    try {
      const lane = { key: keyOf(job.scope), channelId: job.scope.channelId, conversation };
      return await this.turns.run(lane, member, cwd, signal, live, prompt, () => this.output(job));
    } finally {
      job.active.delete(member.id);
      if (!signal.aborted) this.changed(job.scope);
    }
  }

  meetingSend({ channelId, text, mentions, mode, requestId }: RpcParams<"meeting/send">) {
    const channel = this.channel(channelId);
    const scope = this.scope(channel);
    const requestHash = signature("send", text, mentions ?? [], mode ?? "auto");
    if (checkRetry(this.db.request(channelId, requestId), "user", text, requestHash)) return ok;
    const members = this.checkMembers(channel.projectId, channel.memberIds);
    const team = this.team(channel.projectId);
    const selected = routedMeetingMentions(text, members, mentions);
    const roundtable = !selected.length || selected.includes("all") || mode === "roundtable";
    this.db.append(channelId, { kind: "user", author: "你", text, mentions: selected, requestHash }, requestId);
    this.launch(scope, async (job, cwd) => {
      const conversation = this.db.messages(channelId).filter(m => m.kind === "handoff").at(-1)?.seq ?? 0;
      const lead = members.find(m => m.role === "lead");
      const participants = members.map(m => "@" + m.name).join("、");
      const peers = members.filter(m => m.role !== "lead");
      let next = roundtable ? peers : peers.filter(m => selected.includes(m.id));
      const speak = async (member: WorkspaceMember, messages: Transcript[], summarize: boolean) => {
        const meta = { author: member.name, memberId: member.id, runtime: member.runtime, role: member.role, round: job.round };
        try {
          const response = await this.speak(job, cwd, member, conversation, cursor => ({
            text: [`你是项目讨论中的${member.name}。职责：${member.instructions}`, team.sharedInstructions,
              `当前频道成员：${participants}。当前使用仓库 HEAD 的只读快照，仅讨论方案，请用自然语言回复。`,
              summarize ? "主持收口。根据前面的完整讨论，列出已达成共识、分歧与取舍、建议的下一步执行方案。" :
                `第 ${job.round} 轮。针对用户与其他成员观点提出意见。如需某人继续回应，明确 @成员名 并提出问题。`,
              transcript(messages, cursor.discussion)].filter(Boolean).join("\n\n"),
            cursor: { discussion: lastSeq(messages), channel: 0 },
          }));
          job.abort.signal.throwIfAborted();
          const followups = routedMeetingMentions(response.text, members, [], true)
            .flatMap(id => id === "all" ? peers.map(peer => peer.id) : id).filter(id => id !== member.id);
          this.db.append(channelId, { kind: "agent", ...meta, ...response, conclusion: summarize || undefined, mentions: [...new Set(followups)] });
          this.changed(scope);
          return followups;
        } catch (error) {
          if (!job.abort.signal.aborted) {
            this.db.append(channelId, { kind: "error", ...meta, text: errorText(error) });
            this.changed(scope);
          }
          return [];
        }
      };
      for (let round = 1; next.length && round <= (roundtable ? channel.maxRounds : 1); round++) {
        job.round = round;
        const messages = recent(this.db.messages(channelId));
        const wanted = new Set<string>();
        let index = 0;
        const worker = async () => {
          while (index < next.length && !job.abort.signal.aborted) {
            for (const id of await speak(next[index++]!, messages, false)) wanted.add(id);
          }
        };
        await Promise.all(Array.from({ length: Math.min(team.concurrency, next.length) }, worker));
        job.abort.signal.throwIfAborted();
        next = peers.filter(m => wanted.has(m.id) || wanted.has("all"));
      }
      if (lead && (roundtable || selected.includes(lead.id))) await speak(lead, recent(this.db.messages(channelId)), roundtable);
    }, text => this.db.append(channelId, { kind: "error", author: "系统", text }));
    return ok;
  }

  private startHandoff(projectId: string, source: string, context: string, input: { mode: "swarm" | "solo"; goal: string;
    memberId?: string; requireReview?: boolean; requestId: string }) {
    if (input.mode === "solo" && input.memberId && !this.team(projectId).members.some(m => m.id === input.memberId && m.capability === "write")) {
      throw new Error("Solo 任务需要选择可写成员");
    }
    // Workspace IDs are global; a meeting request ID is scoped to its channel or DM.
    return this.start({ ...input, projectId, requestId: randomUUID(), goal: context ? `${input.goal}\n\n${source}\n${context}` : input.goal,
      requireReview: input.mode === "swarm" && !!input.requireReview });
  }

  meetingHandoff(input: RpcParams<"meeting/handoff">) {
    const { channelId, goal, through, requestId, mode, memberId, requireReview } = input;
    const channel = this.channel(channelId);
    const scope = this.scope(channel);
    const requestHash = signature(mode, goal, through, memberId, !!requireReview);
    const old = this.db.request(channelId, requestId);
    if (checkRetry(old, "handoff", goal, requestHash) && old?.workspaceId) return this.state(old.workspaceId);
    const messages = recent(this.db.messages(channelId));
    if (this.current.has(keyOf(scope)) || !messages.length || lastSeq(messages) !== through) throw new Error("请在本轮讨论结束后确认最新结论");
    const result = this.store.workspace.transaction(() => {
      const state = this.startHandoff(channel.projectId, `群聊「${channel.name}」最近讨论`, executionBrief(goal, this.team(channel.projectId).members, messages), input);
      this.db.append(channelId, { kind: "handoff", author: "你", text: goal, workspaceId: state.workspace.id, workspaceMode: mode, requestHash }, requestId);
      return state;
    });
    this.changed(scope);
    return result;
  }

  private dmChannel(scope: MeetingDmScope) {
    this.project(scope.projectId);
    if (!scope.channelId) return;
    const channel = this.channel(scope.channelId);
    if (channel.projectId !== scope.projectId || !channel.memberIds.includes(scope.memberId)) throw new Error("私聊成员或来源频道与当前项目不匹配");
    return channel;
  }
  dmState(scope: MeetingDmScope) {
    const channel = this.dmChannel(scope);
    const job = this.current.get(keyOf(scope));
    return { messages: this.db.dmMessages(scope), running: !!job, live: job?.active.get(scope.memberId) ?? null, startedAt: job?.startedAt ?? null,
      context: channel ? transcript(this.db.messages(channel.id)).slice(-8000) : "", channelName: channel?.name };
  }
  dmSend({ text, requestId, ...scope }: RpcParams<"meeting/dmSend">) {
    const channel = this.dmChannel(scope);
    const requestHash = signature("dm-send", text);
    if (checkRetry(this.db.dmRequest(scope, requestId), "user", text, requestHash)) return ok;
    const member = this.checkMembers(scope.projectId, [scope.memberId])[0]!;
    this.db.appendDm(scope, { kind: "user", author: "你", text, requestHash }, requestId);
    this.launch(scope, async (job, cwd) => {
      const messages = this.db.dmMessages(scope);
      const group = channel ? this.db.messages(channel.id) : [];
      const response = await this.speak(job, cwd, member, 0, cursor => {
        const updates = transcript(group, cursor.channel);
        return {
          text: [`你是${member.name}，与用户单独讨论方案。职责：${member.instructions}`, this.team(scope.projectId).sharedInstructions,
            "仅使用仓库 HEAD 的只读快照查看代码，请用自然语言回答。",
            updates && `来自「${channel!.name}」的讨论背景\n${cursor.channel ? updates : updates.slice(-8000)}`,
            "私聊记录\n" + transcript(messages, cursor.discussion)].filter(Boolean).join("\n\n"),
          cursor: { channel: lastSeq(group), discussion: lastSeq(messages) },
        };
      });
      job.abort.signal.throwIfAborted();
      this.db.appendDm(scope, { kind: "agent", author: member.name, text: response.text, toolCalls: response.toolCalls });
    }, text => this.db.appendDm(scope, { kind: "error", author: member.name, text }));
    return ok;
  }
  dmStop(scope: MeetingDmScope) { this.dmChannel(scope); this.stopScope(scope); return ok; }

  dmSyncToChannel({ summary, requestId, ...scope }: RpcParams<"meeting/dmSyncToChannel">) {
    this.dmChannel(scope);
    const requestHash = signature("sync", summary);
    if (checkRetry(this.db.dmRequest(scope, requestId), "synced", summary, requestHash)) return ok;
    if (!this.db.dmMessages(scope).length) throw new Error("私聊中尚无可同步的讨论");
    const member = this.checkMembers(scope.projectId, [scope.memberId])[0]!;
    this.store.workspace.transaction(() => {
      this.db.append(scope.channelId, { kind: "system", author: "你", text: `来自与 ${member.name} 的 1v1 讨论结论\n\n${summary}` }, `dm:${scope.memberId}:${requestId}`);
      this.db.appendDm(scope, { kind: "synced", author: "你", text: summary, requestHash }, requestId);
    });
    this.changed(scope); this.changed({ projectId: scope.projectId, channelId: scope.channelId });
    return ok;
  }

  dmHandoff({ goal, mode, targetMemberId, requestId, requireReview, ...scope }: RpcParams<"meeting/dmHandoff">) {
    const channel = this.dmChannel(scope);
    const requestHash = signature("dm-handoff", mode, goal, targetMemberId, !!requireReview);
    const old = this.db.dmRequest(scope, requestId);
    if (checkRetry(old, "handoff", goal, requestHash) && old?.workspaceId) return this.state(old.workspaceId);
    const messages = recent(this.db.dmMessages(scope));
    if (!messages.length || this.current.has(keyOf(scope))) throw new Error("请在私聊发言结束后确认执行目标");
    const result = this.store.workspace.transaction(() => {
      const team = this.team(scope.projectId);
      const group = channel ? recent(this.db.messages(channel.id)) : [];
      const context = executionBrief(goal, team.members, group, messages, team.members.find(m => m.id === scope.memberId)?.name);
      const state = this.startHandoff(scope.projectId, "成员 1v1 讨论", context,
        { goal, mode, memberId: targetMemberId, requireReview, requestId });
      this.db.appendDm(scope, { kind: "handoff", author: "你", text: goal, workspaceId: state.workspace.id, workspaceMode: mode, requestHash }, requestId);
      return state;
    });
    this.changed(scope);
    return result;
  }
}
