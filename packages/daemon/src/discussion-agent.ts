import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  type AgentRuntimeAdapter,
  type SimTelemetrySnapshot
} from "@simflow/adapters";
import {
  resolveEffectivePermissionPolicy,
  type SimFlowStore, type WorkflowRunRow
} from "@simflow/db";
import {
  agentName, isReadOnlyAgent, type PermissionPolicy, type RoomMessage, type UnifiedAgentEvent,
  type WatchdogVerdict, type WorkflowNodeSpec
} from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";
import { AgentTurnRunner, UnconfirmedTurnError } from "./agent-turn.js";
import { parseWatchdogVerdict } from "./agent-feedback.js";
import { LEAD_DEV_VALIDATION_GUIDANCE } from "./agent-prompts.js";

export class DiscussionAgent {
  private readonly sessions = new Map<
    string,
    { id: string; adapter: AgentRuntimeAdapter; cwd: string; epoch: number; generation: number; configKey: string; roomSeq: number; sandboxMode: string }
  >();
  constructor(
    private readonly store: SimFlowStore,
    private readonly worktrees: WorktreeManager,
    private readonly turns: AgentTurnRunner,
    private readonly pickAdapter: (node: WorkflowNodeSpec, policy: PermissionPolicy) => AgentRuntimeAdapter,
  ) {}

  async clarify(opts: {
    run: WorkflowRunRow;
    node: WorkflowNodeSpec;
    roomDelta: RoomMessage[];
    turnId: string;
    addressedSeq?: number;
    privateQuestion?: string;
    context?: string;
    signal?: AbortSignal;
    onClarifyEvent?: (node: WorkflowNodeSpec, turnId: string, event: UnifiedAgentEvent) => void;
  }): Promise<{
    ok: boolean;
    externalTurnId?: string;
    text: string;
    reasoningSummary?: string;
    ackLost?: boolean;
    errorMessage?: string;
  }> {
    const { run, node } = opts;
    const project = this.store.getProject(run.project_id);
    const policy = resolveEffectivePermissionPolicy(run, project);
    const readOnly = policy === "role_read_only" && isReadOnlyAgent(node);
    const sandboxMode = readOnly ? "read-only" : "danger-full-access";
    const adapter = this.pickAdapter(node, policy);
    const channel = opts.privateQuestion ? "private" : "room";
    const sessionKey = `clarify:${channel}:${run.id}:${node.id}`;
    const signal = opts.signal ?? new AbortController().signal;

    try {
      signal.throwIfAborted();
      const namespace = `${run.id}-${createHash("sha256").update(node.id).digest("hex").slice(0, 16)}-${channel}`;
      const cwd = readOnly && project
        ? await this.worktrees.exportRunSnapshot(run.worktree_path, join(project.repo_path, ".simflow", "runs", run.id), await this.worktrees.getHeadSha(run.worktree_path))
        : await this.worktrees.discussionWorktree(namespace, run.worktree_path);
      const model = node.config.model;
      const effort = node.config.reasoningEffort;
      const configKey = JSON.stringify([node.type, model, effort, node.label, node.config.instructions]);
      await adapter.start();
      signal.throwIfAborted();

      let session = this.sessions.get(sessionKey);
      if (
        node.config.reuseSession === false ||
        !session ||
        session.adapter !== adapter ||
        session.cwd !== cwd ||
        session.configKey !== configKey ||
        session.epoch !== adapter.connectionEpoch ||
        session.generation !== run.generation
      ) {
        const id = await adapter.createSession({
          cwd,
          model,
          effort,
          sandboxMode,
          mode: readOnly ? "plan" : "auto",
          approvalPolicy: readOnly ? "on-request" : "never",
        });
        signal.throwIfAborted();
        session = {
          id,
          adapter,
          cwd,
          epoch: adapter.connectionEpoch,
          generation: run.generation,
          configKey,
          roomSeq: 0,
          sandboxMode,
        };
        this.sessions.set(sessionKey, session);
      }

      const transcript = opts.roomDelta
        .filter((message) => message.seq > session.roomSeq || message.seq === opts.addressedSeq)
        .map((m) => `[#${m.seq} ${m.sender}->${m.target}] ${m.content}`)
        .join("\n");

      const prompt = [
        `角色：${agentName(node)}（${node.role}）。${node.config.instructions ?? ""}`,
        node.role === "lead_dev" ? LEAD_DEV_VALIDATION_GUIDANCE : undefined,
        node.role === "advisor"
          ? "你负责答疑。结合提供的运行记录和工件核实问题，说明证据所属轮次。只回答问题，保持项目文件原样。"
          : node.role === "watchdog"
            ? "你是仿真运行监察员，负责在仿真长时间运行时排查卡死、死循环或原地打转。结合运行记录、巡检日志和工件回答问题，保持项目文件原样。"
            : opts.privateQuestion
              ? "你在独立工作树中回应用户的私聊微调或提问。请直接回答并给出可执行建议。"
              : "你在独立的群聊工作树中查看当前已提交的源码。请就被点名的问题讨论需求与验收方法，具体实施由工作流节点负责。",
        opts.context,
        opts.addressedSeq ? `请回应群聊中点名你的用户消息 #${opts.addressedSeq}。` : undefined,
        transcript ? `共享群聊记录：\n${transcript}` : "共享群聊暂无新消息。",
        opts.privateQuestion ? `用户私聊提问：${opts.privateQuestion}` : undefined,
      ]
        .filter(Boolean)
        .join("\n\n");

      const result = await this.turns.runTurn(
        {
          adapter,
          sessionId: session.id,
          signal,
          readOnlyDiscussion: readOnly,
          onEvent: (event) => opts.onClarifyEvent?.(node, opts.turnId, event),
        },
        prompt,
        model,
        effort,
      );

      signal.throwIfAborted();
      session.roomSeq = opts.roomDelta.at(-1)?.seq ?? session.roomSeq;
      return {
        ok: true,
        externalTurnId: result.turnId,
        text: result.finalText,
        reasoningSummary: result.reasoningSummary,
      };
    } catch (error) {
      if (error instanceof UnconfirmedTurnError) {
        this.sessions.delete(sessionKey);
      }
      throw error;
    }
  }

  async inspectSimulation(opts: {
    run: WorkflowRunRow;
    watchdogNode: WorkflowNodeSpec;
    simNode: WorkflowNodeSpec;
    iteration: number;
    checkIndex: number;
    turnId: string;
    snapshot: SimTelemetrySnapshot;
    signal?: AbortSignal;
    onEvent?: (event: UnifiedAgentEvent) => void;
  }): Promise<{
    verdict: WatchdogVerdict;
    rawText: string;
    externalTurnId?: string;
    reasoningSummary?: string;
  }> {
    const { run, watchdogNode, simNode, iteration, checkIndex, snapshot } = opts;
    const project = this.store.getProject(run.project_id);
    const policy = resolveEffectivePermissionPolicy(run, project);
    const readOnly = policy === "role_read_only" && isReadOnlyAgent(watchdogNode);
    const sandboxMode = readOnly ? "read-only" : "danger-full-access";
    const adapter = this.pickAdapter(watchdogNode, policy);
    const sessionKey = `watchdog:inspect:${run.id}:${watchdogNode.id}`;
    const signal = opts.signal ?? new AbortController().signal;

    try {
      signal.throwIfAborted();
      const namespace = `${run.id}-${createHash("sha256").update(watchdogNode.id).digest("hex").slice(0, 16)}-inspect`;
      const cwd = readOnly && project
        ? await this.worktrees.exportRunSnapshot(run.worktree_path, join(project.repo_path, ".simflow", "runs", run.id), await this.worktrees.getHeadSha(run.worktree_path))
        : await this.worktrees.discussionWorktree(namespace, run.worktree_path);
      const model = watchdogNode.config.model;
      const effort = watchdogNode.config.reasoningEffort;
      const configKey = JSON.stringify([watchdogNode.type, model, effort, watchdogNode.label, watchdogNode.config.instructions]);
      await adapter.start();
      signal.throwIfAborted();

      let session = this.sessions.get(sessionKey);
      if (
        watchdogNode.config.reuseSession === false ||
        !session ||
        session.adapter !== adapter ||
        session.cwd !== cwd ||
        session.configKey !== configKey ||
        session.epoch !== adapter.connectionEpoch ||
        session.generation !== run.generation
      ) {
        const id = await adapter.createSession({
          cwd,
          model,
          effort,
          sandboxMode,
          mode: readOnly ? "plan" : "auto",
          approvalPolicy: readOnly ? "on-request" : "never",
        });
        signal.throwIfAborted();
        session = {
          id,
          adapter,
          cwd,
          epoch: adapter.connectionEpoch,
          generation: run.generation,
          configKey,
          roomSeq: 0,
          sandboxMode,
        };
        this.sessions.set(sessionKey, session);
      }

      const telemetryForPrompt = {
        simNode: { id: simNode.id, label: simNode.label, command: snapshot.command },
        iteration,
        checkIndex,
        elapsedSec: snapshot.elapsedSec,
        activeProcessCount: snapshot.activeProcessCount,
        processes: snapshot.processes,
        totalStdoutBytes: snapshot.totalStdoutBytes,
        totalStderrBytes: snapshot.totalStderrBytes,
        secondsSinceLastLog: snapshot.secondsSinceLastLog,
        stdoutTail: snapshot.stdoutTail,
        stderrTail: snapshot.stderrTail,
        multiSeedProgress: snapshot.multiSeedProgress,
        outputDir: snapshot.outputDir,
        heartbeats: snapshot.heartbeats,
        deltaSinceLastCheck: snapshot.deltaSinceLastCheck,
        previewImagePaths: snapshot.previewImagePaths,
      };

      const prompt = [
        `角色：${agentName(watchdogNode)}（simulation watchdog）。${watchdogNode.config.instructions ?? ""}`,
        "你正在实时巡检一个运行中的 MuJoCo 仿真进程。请保持项目文件原样，不要修改任何代码，只基于下方实时探针数据（以及附带的实时画面快照）判断仿真是否正常推进、原地打转/震荡，或已经卡死/死锁。",
        "判定标准参考：",
        "- healthy：仿真时间 sim_time 正常增长、日志或输出目录持续更新、误差在改善或处于合理轨迹推进中。",
        "- spinning：进程仍在运行，但机器人原地打转/往复震荡/卡墙（如 heartbeat 中 looping_ratio 很高、window_path_length_m 大而 window_net_displacement_m 极小、误差长期停滞或恶化，或实时画面/日志明显反复循环无进展）。",
        "- hung：进程死锁、卡在渲染/IO/等待输入、长时间无新日志且无文件写入且 sim_time 停滞、或高 CPU 空转但步数与 sim_time 毫无增长。",
        "- uncertain：当前证据尚不足以确认异常（例如刚启动仍在编译/初始化或采样不足），建议继续观察。",
        `实时运行探针（第 ${checkIndex} 次巡检，迭代 #${iteration}，已运行 ${snapshot.elapsedSec}s）：\n${JSON.stringify(telemetryForPrompt, null, 2)}`,
        snapshot.previewImagePaths.length > 0 && watchdogNode.type !== "agent.cli"
          ? `已附带 ${snapshot.previewImagePaths.length} 张实时仿真截图（${snapshot.previewImagePaths.join(", ")}），请结合画面检查机器人姿态与运动状态。`
          : undefined,
        '只返回一个 JSON 对象，不要输出多余说明文字，格式严格为：{"status":"healthy|spinning|hung|uncertain","confidence":0.0到1.0,"reason":"简明中文诊断依据","recommendedAction":"continue|warn|kill_and_feedback","suspectedCause":"可能的根因（可选）","suggestedFix":"给主架构师的修复建议（可选）"}。',
      ]
        .filter(Boolean)
        .join("\n\n");

      const result = await this.turns.runTurn(
        {
          adapter,
          sessionId: session.id,
          signal,
          readOnlyDiscussion: readOnly,
          onEvent: (event) => opts.onEvent?.(event),
        },
        prompt,
        model,
        effort,
        snapshot.previewImagePaths.length > 0 && watchdogNode.type !== "agent.cli" ? snapshot.previewImagePaths : undefined,
      );

      signal.throwIfAborted();
      const verdict = parseWatchdogVerdict(result.finalText);
      return {
        verdict,
        rawText: result.finalText,
        externalTurnId: result.turnId,
        reasoningSummary: result.reasoningSummary,
      };
    } catch (error) {
      if (error instanceof UnconfirmedTurnError) {
        this.sessions.delete(sessionKey);
      }
      throw error;
    }
  }
}
