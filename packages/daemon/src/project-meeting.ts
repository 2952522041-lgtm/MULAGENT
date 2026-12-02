import { mkdir, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AgentRuntimeAdapter } from "@simflow/adapters";
import type { SimFlowStore, ProjectRow } from "@simflow/db";
import type { RpcParams, WorkspaceDetails, WorkspaceTeam } from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";
import type { AgentRegistry } from "./agent-registry.js";
import { AgentTurnRunner } from "./agent-turn.js";

const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

interface Round {
  active: Map<string, { speaker: string; text: string; status: string }>;
  abort: AbortController;
  done: Promise<void>;
}
export class ProjectMeetingService {
  private readonly meetingRounds = new Map<string, Round>();
  private readonly sessions = new Map<string, { adapter: AgentRuntimeAdapter; id: string; epoch: number; cwd: string }>();
  private readonly root: string;
  private readonly cleanup: Promise<void>;
  constructor(private readonly store: SimFlowStore, private readonly worktrees: WorktreeManager, dataDir: string,
    private readonly registry: AgentRegistry, private readonly readOnlyAgy: AgentRuntimeAdapter | undefined,
    private readonly project: (id: string) => ProjectRow, private readonly team: (id: string) => WorkspaceTeam,
    private readonly start: (input: RpcParams<"workspace/start">) => WorkspaceDetails,
    private readonly state: (id: string) => WorkspaceDetails, private readonly broadcast: (event: Record<string, unknown>) => void) {
    const parent = join(dataDir, "meeting-snapshots");
    this.root = join(parent, `${process.pid}-${randomUUID()}`);
    this.cleanup = this.cleanStaleInstances(parent).catch(error => console.warn("群聊快照回收失败", errorText(error)));
  }

  private async cleanStaleInstances(parent: string) {
    await mkdir(parent, { recursive: true });
    if (!(await lstat(parent)).isDirectory()) throw new Error("群聊快照根目录无效");
    for (const item of await readdir(parent, { withFileTypes: true })) {
      const match = /^(?:(\d+)-)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.exec(item.name);
      if (!item.isDirectory() || !match) continue;
      if (match[1]) {
        try { process.kill(Number(match[1]), 0); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      }
      await this.worktrees.cleanupReadOnlySnapshotAsync(join(parent, item.name));
    }
  }

  private async projectSnapshot(projectId: string, repo: string, sha: string) {
    const directory = join(this.root, createHash("sha256").update(projectId).digest("hex"));
    const cwd = await this.worktrees.exportReadOnlySnapshotAsync(repo, sha, join(directory, sha), { skipDanglingSymlinks: true });
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name === sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.name)) continue;
      const obsolete = join(directory, item.name);
      for (const [key, session] of this.sessions) if (session.cwd === obsolete) this.sessions.delete(key);
      await this.worktrees.cleanupReadOnlySnapshotAsync(obsolete);
    }
    return cwd;
  }
  private get db() { return this.store.workspace; }
  stop(projectId: string) {
    const round = this.meetingRounds.get(projectId);
    round?.abort.abort(new Error("用户已停止本轮讨论"));
    return { ok: !!round };
  }
  async close() {
    for (const round of this.meetingRounds.values()) round.abort.abort(new Error("后台已退出"));
    await Promise.allSettled([...this.meetingRounds.values()].map(round => round.done));
    await this.cleanup;
    await this.worktrees.cleanupReadOnlySnapshotAsync(this.root);
  }

  meetingState(projectId: string) {
    this.project(projectId);
    const round = this.meetingRounds.get(projectId);
    const live = round ? [...round.active.values()] : [];
    return { messages: this.db.meeting(projectId), speaker: round ? live.map(item => item.speaker).join("、") || "准备讨论" : null, live };

  }

  private meetingChanged(projectId: string) {
    this.broadcast({ type: "meeting_changed", projectId });
  }

  private meetingContext(projectId: string) {
    const messages = this.db.meeting(projectId);
    const lastHandoff = messages.reduce((seq, message) => message.kind === "handoff" ? message.seq : seq, 0);
    return messages.filter(m => m.seq > lastHandoff && (m.kind === "user" || m.kind === "agent"))
      .map(m => `${m.author} › ${m.text}`).join("\n\n");
  }

  meetingSend({ projectId, text, memberIds, requestId }: RpcParams<"meeting/send">) {
    const project = this.project(projectId);
    if (this.db.meetingRequest(projectId, requestId)) return { ok: true };
    if (this.meetingRounds.has(projectId)) throw new Error("请等待本轮成员发言结束");
    const team = this.team(projectId);
    const speakers = [...new Set(memberIds)].map(id => {
      const member = team.members.find(m => m.id === id);
      if (!member) throw new Error("讨论成员已变更，请重新选择");
      if (!["codex", "agy", "cli:claude", "cli:gemini"].includes(member.runtime)) throw new Error(`${member.name} 的 CLI 不支持只读讨论`);
      return member;
    }).sort((a, b) => Number(a.role === "lead") - Number(b.role === "lead"));
    this.db.addMeetingMessage(projectId, { kind: "user", author: "你", text }, requestId);
    const round: Round = { active: new Map(), abort: new AbortController(), done: Promise.resolve() };
    this.meetingRounds.set(projectId, round);
    this.meetingChanged(projectId);
    const signal = round.abort.signal;
    let outputTimer: ReturnType<typeof setTimeout> | undefined;
    round.done = (async () => {
      const turns = new AgentTurnRunner(this.store, {});
      await this.cleanup;
      signal.throwIfAborted();
      const sha = await this.worktrees.getHeadSha(project.repo_path);
      const cwd = await this.projectSnapshot(projectId, project.repo_path, sha);
      const conversation = this.db.meeting(projectId).filter(message => message.kind === "handoff").at(-1)?.seq ?? 0;
      const speak = async (member: typeof speakers[number], context: string) => {
        if (signal.aborted) return;
        const live = { speaker: member.name, text: "", status: "正在准备发言…" };
        round.active.set(member.id, live);
        const key = JSON.stringify([projectId, conversation, member, sha]);
        this.meetingChanged(projectId);
        try {
          const adapter = member.runtime === "agy" ? this.readOnlyAgy : member.runtime === "cli:gemini" ? this.registry.workspaceLead(member.runtime, true) : this.registry.get(member.runtime);
          if (!adapter) throw new Error("当前 CLI 尚未配置只读讨论模式");
          await adapter.start();
          signal.throwIfAborted();
          const previous = this.sessions.get(key);
          const sessionId = previous?.adapter === adapter && previous.epoch === adapter.connectionEpoch ? previous.id : await adapter.createSession({ cwd, sandboxMode: "read-only", approvalPolicy: "never",
            mode: "plan", model: member.model || undefined, effort: member.effort || undefined });
          signal.throwIfAborted();
          this.sessions.set(key, { adapter, id: sessionId, epoch: adapter.connectionEpoch, cwd });
          const prompt = [`你是项目讨论中的${member.name}。职责：${member.instructions}`, team.sharedInstructions,
            "当前仅讨论方案，不修改仓库、不执行开发、不派工。回应用户及前面成员的意见，说明取舍。Lead 请总结共识和待定问题。直接用自然语言发言。",
            context.slice(-32000)].filter(Boolean).join("\n\n");
          const reply = await turns.runTurn({ adapter, sessionId, signal, readOnlyDiscussion: true, readOnlyRoot: cwd, onEvent: event => {
            if (signal.aborted) return;
            if (event.type === "text_delta") {
              live.text += event.text.slice(0, Math.max(0, 120000 - live.text.length));
              live.status = "";
            } else {
              let status: string;
              if (event.type === "thinking_delta") status = "正在思考…";
              else if (event.type === "tool_call_start") status = /^(?:read|search|grep)/i.test(event.toolName) ? "正在查看代码…" : "正在使用工具…";
              else if (event.type === "tool_call_end") status = "正在整理结果…";
              else return;
              if (status === live.status) return;
              live.status = status;
            }
            if (!outputTimer) outputTimer = setTimeout(() => {
              outputTimer = undefined;
              this.broadcast({ type: "meeting_output", projectId, live: [...round.active.values()] });
            }, 100);
          } },
            prompt, member.model || undefined, member.effort || undefined);
          if (!reply.finalText.trim()) throw new Error(reply.finalText || "讨论未收到完整回复");
          signal.throwIfAborted();
          this.db.addMeetingMessage(projectId, { kind: "agent", author: member.name, text: reply.finalText });
        } catch (err) {
          this.sessions.delete(key);
          this.db.addMeetingMessage(projectId, { kind: "error", author: member.name, text: errorText(err) });
        } finally {
          round.active.delete(member.id);
          this.meetingChanged(projectId);
        }
      };
      const peers = speakers.filter(member => member.role !== "lead");
      const context = this.meetingContext(projectId);
      for (let start = 0; start < peers.length && !signal.aborted; start += team.concurrency) {
        await Promise.all(peers.slice(start, start + team.concurrency).map(member => speak(member, context)));
      }
      const lead = speakers.find(member => member.role === "lead");
      if (lead) await speak(lead, this.meetingContext(projectId));
    })().catch(error => { this.db.addMeetingMessage(projectId, { kind: "error", author: "系统", text: errorText(error) }); }).finally(() => { clearTimeout(outputTimer); this.meetingRounds.delete(projectId); this.meetingChanged(projectId); });
    return { ok: true };
  }

  meetingHandoff({ projectId, goal, through, requestId, requireReview }: RpcParams<"meeting/handoff">) {
    const old = this.db.meetingRequest(projectId, requestId);
    if (old?.workspaceId) return this.state(old.workspaceId);
    const last = this.db.meeting(projectId).at(-1);
    if (this.meetingRounds.has(projectId) || !last || last.seq !== through || last.kind === "handoff")
      throw new Error("请在本轮讨论结束后确认最新结论");
    const context = this.meetingContext(projectId).slice(-11000);
    const state = this.db.transaction(() => {
      const result = this.start({ projectId, goal: `${goal}\n\n项目群聊记录（最近讨论）\n${context}`, requireReview: requireReview ?? false, requestId });
      this.db.addMeetingMessage(projectId, { kind: "handoff", author: "你", text: goal, workspaceId: result.workspace.id }, requestId);
      return result;
    });
    this.meetingChanged(projectId);
    return state;
  }

}
