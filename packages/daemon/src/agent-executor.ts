import { AgentTurnRunner, UnconfirmedTurnError } from "./agent-turn.js";
import { LEAD_DEV_VALIDATION_GUIDANCE } from "./agent-prompts.js";
import { DiscussionAgent } from "./discussion-agent.js";
import type { AgentRegistry } from "./agent-registry.js";
import { REVIEW_VERDICT_JSON_SCHEMA, buildRecoveryContextSummary, readArtifactExcerpt, formatSimReportForPrompt, formatWatchdogForPrompt, parseReview, collectVisualFeedbackImages } from "./agent-feedback.js";
import { basename, join } from "node:path";
import {
  AgyAcpAdapter, runAgyStructuredTask,
  type AgentRuntimeAdapter
} from "@simflow/adapters";
import {
  resolveEffectivePermissionPolicy,
  type SimFlowStore
} from "@simflow/db";
import {
  atomicWriteFile,
  buildSimConvergenceSummary,
  resolveGraphPrimaryMetric,
  type NodeExecutionContext,
  type NodeExecutionOutcome,
} from "@simflow/engine";
import {
  agentName, agentRuntimeForNode, agentRuntimeLabel, isReadOnlyAgent,
  findConfiguredModel, ReviewVerdictSchema, type ModelDescriptor, type PermissionPolicy, type ReviewVerdict, type UnifiedAgentEvent, type WorkflowGraphSpec,
  type WorkflowNodeSpec
} from "@simflow/protocol";
import type { WorktreeManager } from "@simflow/worktree";

export interface AgentExecutorOptions {
  onApprovalRequested?: (runId: string, payload: Record<string, unknown>) => void;
  readOnlyAgyAdapter?: AgentRuntimeAdapter;
  structuredTaskRunner?: typeof runAgyStructuredTask;
}

export class AgentExecutor {
  private readonly sessions = new Map<
    string,
    { id: string; adapter: AgentRuntimeAdapter; cwd: string; epoch: number; generation: number; configKey: string; roomSeq: number; sandboxMode: string }
  >();
  private readonly leaseOwners = new Map<string, { adapter: AgentRuntimeAdapter; epoch: number }>();
  private readonly activeExecutions = new WeakMap<AgentRuntimeAdapter, Set<string>>();
  private readonly modelCatalogCache = new WeakMap<AgentRuntimeAdapter, { epoch: number; fetchedAt: number; models: ModelDescriptor[] }>();
  readonly turns: AgentTurnRunner;
  readonly discussion: DiscussionAgent;

  constructor(
    private readonly store: SimFlowStore,
    private readonly worktrees: WorktreeManager,
    private readonly registry: AgentRegistry,
    private readonly onEvent: (ctx: NodeExecutionContext, event: UnifiedAgentEvent) => void,
    private readonly options: AgentExecutorOptions = {},
  ) {
    this.turns = new AgentTurnRunner(store, options);
    this.discussion = new DiscussionAgent(store, worktrees, this.turns, (node, policy) => this.pickAdapter(node, policy));
  }

  private pickAdapter(node: WorkflowNodeSpec, policy: PermissionPolicy): AgentRuntimeAdapter {
    const runtime = agentRuntimeForNode(node);
    if (!runtime) throw new Error("Agent 节点未配置 CLI");
    if (policy === "role_read_only" && node.type === "agent.cli") {
      throw new Error(`${agentRuntimeLabel(runtime)} CLI 无法执行此运行的角色只读与工具审批策略`);
    }
    if (runtime === "agy" && policy === "role_read_only" && isReadOnlyAgent(node) && this.options.readOnlyAgyAdapter) {
      return this.options.readOnlyAgyAdapter;
    }
    return this.registry.get(runtime);
  }

  private async resolveSupportsVision(adapter: AgentRuntimeAdapter, node: WorkflowNodeSpec): Promise<boolean> {
    if (typeof node.config.supportsVision === "boolean") return node.config.supportsVision;
    const now = Date.now();
    const cached = this.modelCatalogCache.get(adapter);
    let catalog: ModelDescriptor[];
    if (cached && cached.epoch === adapter.connectionEpoch && now - cached.fetchedAt < 60_000) {
      catalog = cached.models;
    } else {
      try {
        catalog = await adapter.listModels();
        this.modelCatalogCache.set(adapter, {
          epoch: adapter.connectionEpoch,
          fetchedAt: now,
          models: catalog,
        });
      } catch {
        return false;
      }
    }
    if (catalog.length === 0) return false;
    if (node.config.model) {
      const matched = findConfiguredModel(catalog, node.config.model);
      if (matched) return Boolean(matched.supportsVision);
    }
    return catalog.every((m) => m.supportsVision);
  }

  async frozenTree(ctx: NodeExecutionContext, artifactsRoot: string): Promise<{ cwd: string; sha: string }> {
    const sha = ctx.incomingEnvelope.commitSha ?? await this.worktrees.getHeadSha(ctx.run.worktree_path);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) throw new Error("交接工件缺少有效的 Git 提交 SHA");
    const cwd = await this.worktrees.exportRunSnapshot(ctx.run.worktree_path, artifactsRoot, sha);
    return { cwd, sha };
  }

  async run(ctx: NodeExecutionContext, artifactsRoot: string): Promise<NodeExecutionOutcome> {
    const { node, run, execution } = ctx;
    const project = this.store.getProject(run.project_id);
    const effectivePolicy = resolveEffectivePermissionPolicy(run, project);
    const privateTurn = ctx.incomingEnvelope.metadata?.privateMessage === true;
    const isReadOnlyRole =
      effectivePolicy === "role_read_only" &&
      isReadOnlyAgent(node);

    const adapter = this.pickAdapter(node, effectivePolicy);
    const sessionKey = `${run.id}:${node.id}:${isReadOnlyRole ? "ro" : "rw"}`;
    const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
    const separateBranch = !isReadOnlyRole && graph.worktreeMode === "per_dev_branch";
    const worktree = separateBranch
      ? this.worktrees.writerWorktreePath(run.id, node.id)
      : run.worktree_path;
    const leaseAbort = new AbortController();
    const signal = AbortSignal.any([ctx.signal, leaseAbort.signal]);

    let token: number | undefined;
    let renewal: NodeJS.Timeout | undefined;
    let cwd = worktree;
    let frozenSha: string | undefined;

    if (isReadOnlyRole) {
      const frozen = await this.frozenTree(ctx, artifactsRoot);
      cwd = frozen.cwd;
      frozenSha = frozen.sha;
    } else {
      const lease = await this.worktrees.acquireLease({
        worktreePath: worktree,
        executionId: execution.id,
        confirmOldWriterExited: async (oldExecutionId) => {
          const owner = this.leaseOwners.get(oldExecutionId);
          if (!owner) {
            const row = this.store.getExecution(oldExecutionId);
            return !row || !["running", "waiting"].includes(row.state);
          }
          const ownerAdapter = owner.adapter;
          const activeOnRuntime = this.activeExecutions.get(ownerAdapter);
          if (activeOnRuntime?.has(oldExecutionId)) return false;
          if (ownerAdapter.connectionEpoch !== owner.epoch) {
            this.leaseOwners.delete(oldExecutionId);
            return true;
          }
          if (activeOnRuntime?.size) return false;
          await ownerAdapter.stop();
          this.leaseOwners.delete(oldExecutionId);
          return true;
        },
      });
      if (!lease.ok) throw new Error(lease.reason);
      token = lease.fencingToken;
      renewal = setInterval(() => {
        if (!this.store.renewWorktreeLease(worktree, execution.id, token!)) {
          leaseAbort.abort(new Error("工作树写锁续约失败"));
        }
      }, 20_000);
    }

    let safeToRelease = true;
    const activeOnRuntime = this.activeExecutions.get(adapter) ?? new Set<string>();
    this.activeExecutions.set(adapter, activeOnRuntime);
    activeOnRuntime.add(execution.id);

    try {
      signal.throwIfAborted();
      if (separateBranch) await this.worktrees.writerWorktree(run.id, node.id, run.worktree_path, ctx.incomingEnvelope.commitSha);
      signal.throwIfAborted();
      const model = node.config.model;
      const effort = node.config.reasoningEffort;
      const sandboxMode = isReadOnlyRole ? "read-only" : "danger-full-access";
      const sessionMode = isReadOnlyRole ? "plan" : (node.config.mode === "refactor" ? "auto" : (node.config.mode ?? "auto"));
      const configKey = JSON.stringify([node.type, model, effort, node.label, node.config.instructions, sandboxMode]);

      await adapter.start();
      if (!isReadOnlyRole) {
        this.leaseOwners.set(execution.id, { adapter, epoch: adapter.connectionEpoch });
      }
      signal.throwIfAborted();

      let session = this.sessions.get(sessionKey);
      let rebuiltRecoveryContext: string | undefined;
      const needsNewOrResume =
        node.config.reuseSession === false ||
        !session ||
        session.adapter !== adapter ||
        session.cwd !== cwd ||
        session.configKey !== configKey ||
        session.epoch !== adapter.connectionEpoch ||
        session.generation !== run.generation ||
        session.sandboxMode !== sandboxMode;

      if (needsNewOrResume) {
        const persisted = this.store.getNodeSession(run.id, node.id);
        let resumedId: string | null = null;
        if (
          node.config.reuseSession !== false &&
          !session &&
          persisted?.external_session_id &&
          persisted.runtime === adapter.runtime
        ) {
          try {
            await adapter.resumeSession(persisted.external_session_id, {
              cwd,
              sandboxMode,
              approvalPolicy: effectivePolicy === "role_read_only" ? "on-request" : "never",
            });
            resumedId = persisted.external_session_id;
          } catch {
            // Fall back to fresh session with recovery context summary
            rebuiltRecoveryContext = buildRecoveryContextSummary(run, artifactsRoot, ctx.incomingEnvelope.artifacts);
          }
        }

        if (resumedId) {
          session = {
            id: resumedId,
            adapter,
            cwd,
            epoch: adapter.connectionEpoch,
            generation: run.generation,
            configKey,
            roomSeq: persisted?.last_synced_room_seq ?? 0,
            sandboxMode,
          };
          this.sessions.set(sessionKey, session);
        } else {
          const id = await adapter.createSession({
            cwd,
            model,
            effort,
            sandboxMode,
            approvalPolicy: effectivePolicy === "role_read_only" ? "on-request" : "never",
            mode: sessionMode,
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
          this.store.bindExternalSessionId(run.id, node.id, id, agentRuntimeForNode(node));
        }
      }

      const activeSession = session!;
      const roomDelta = this.store.listRoomMessages(run.id, activeSession.roomSeq, ctx.roomSeqTo);
      const spec = readArtifactExcerpt(artifactsRoot, ctx.incomingEnvelope.specPath);
      const patchPath = [...ctx.incomingEnvelope.artifacts].reverse().find((path) => path.endsWith("/changes.patch"));
      const patch = node.role === "reviewer" ? readArtifactExcerpt(artifactsRoot, patchPath) : undefined;
      const sim = graph.nodes.find((n) => n.type === "sim.mujoco");
      const metricSpec = resolveGraphPrimaryMetric(graph);
      const triggerSimRecord = ctx.incomingEnvelope.simIterationId
        ? this.store.getSimIteration(ctx.incomingEnvelope.simIterationId)
        : undefined;
      const includeConvergenceHistory =
        !privateTurn && (node.role === "architect" || Boolean(triggerSimRecord) || Boolean(ctx.incomingEnvelope.report));
      const convergenceSummary = includeConvergenceHistory
        ? buildSimConvergenceSummary({
            rows: this.store.listSimIterations(run.id),
            generation: run.generation,
            primaryMetric: metricSpec.primaryMetric,
            direction: metricSpec.direction,
            triggerSimIterationId: triggerSimRecord?.id ?? ctx.incomingEnvelope.simIterationId,
            maxRounds: 8,
          })
        : null;
      const supportsVision = await this.resolveSupportsVision(adapter, node);
      const visualImages = !privateTurn
        ? collectVisualFeedbackImages(ctx, artifactsRoot, supportsVision, triggerSimRecord)
        : [];

      const simContract = !privateTurn && sim
        ? [
            node.role === "lead_dev"
              ? "仿真节点的输出接口（供代码实现参考）："
              : `仿真节点执行 ${sim.config.simCommand ?? 'python3 scripts/eval_sim.py --out-dir "$SIMFLOW_OUT_DIR"'}`,
            "本次生成的 $SIMFLOW_OUT_DIR/metrics.json 必须提供 status (completed/timeout/error/stalled)、布尔 exploded、数字或 null 的 metrics 字典。",
            "checks 是含 name、布尔 passed、可选 detail 的数组。artifacts 可提供 video 路径、plots 和 keyframes 路径数组。",
            "长时仿真建议每隔数秒原子覆盖写入 $SIMFLOW_OUT_DIR/heartbeat.json（sim_time、step、window_path_length_m、window_net_displacement_m、looping_ratio、error_trend）与可选的 $SIMFLOW_OUT_DIR/live_preview.png，供旁置仿真监察员在运行中途排查卡死或打转。",
            `主指标：${metricSpec.primaryMetric}（方向：${metricSpec.direction}）。通过条件：${metricSpec.passExpression ?? "所有检查通过"}。`,
          ].join("\n")
        : undefined;

      const prompt = [
        `角色：${agentName(node)}（${node.role}）`,
        node.config.instructions,
        isReadOnlyRole ? "权限提示：当前运行已启用角色只读隔离，你处于只读冻结快照目录中，禁止修改源码文件。" : undefined,
        rebuiltRecoveryContext,
        ctx.incomingEnvelope.metadata?.agentOutputPath
          ? readArtifactExcerpt(artifactsRoot, String(ctx.incomingEnvelope.metadata.agentOutputPath))
          : undefined,
        node.role === "lead_dev"
          ? `按方案在当前运行的工作树中实现改动。${LEAD_DEV_VALIDATION_GUIDANCE}有合适的局部检查就报告结果，否则说明原因。随后交接，由工作流提交快照。`
          : undefined,
        node.role === "architect" && !privateTurn
          ? "结合用户目标、当前源码、跨轮收敛趋势和仿真视觉报告，直接回复可执行的方案正文。引擎会将回复保存为新方案，已有共识和运行工件仅作为输入。"
          : undefined,
        node.role === "architect" && simContract
          ? "方案中的主开发自查只安排与改动相关的局部快检，完整仿真单列为仿真节点的验收步骤。"
          : undefined,
        node.role === "reviewer" && !privateTurn
          ? '只返回一个 JSON 对象，格式为 {"approved":true或false,"severity":"none|low|medium|high|critical","summary":"审查结论","issues":[{"description":"问题"}]}。'
          : undefined,
        `任务：${ctx.incomingEnvelope.summary}`,
        `工件：${ctx.incomingEnvelope.artifacts.join(", ")}`,
        simContract,
        spec ? `方案正文：\n${spec}` : undefined,
        patch ? `代码改动：\n${patch}` : undefined,
        ctx.incomingEnvelope.review ? `上次审查：${JSON.stringify(ctx.incomingEnvelope.review)}` : undefined,
        ctx.incomingEnvelope.check
          ? `命令门禁结果：passed=${ctx.incomingEnvelope.check.passed}，exitCode=${ctx.incomingEnvelope.check.exitCode}，cmd=${ctx.incomingEnvelope.check.command}${ctx.incomingEnvelope.check.stderrTail ? `\nstderr:\n${ctx.incomingEnvelope.check.stderrTail}` : ""}${ctx.incomingEnvelope.check.stdoutTail ? `\nstdout:\n${ctx.incomingEnvelope.check.stdoutTail}` : ""}`
          : undefined,
        ctx.incomingEnvelope.human
          ? `人工审批结论：${ctx.incomingEnvelope.human.approved ? "通过" : "打回修改"}${ctx.incomingEnvelope.human.comment ? `，批注意见：${ctx.incomingEnvelope.human.comment}` : ""}`
          : undefined,
        convergenceSummary?.markdown || undefined,
        ctx.incomingEnvelope.report ? `仿真报告：${formatSimReportForPrompt(ctx.incomingEnvelope.report, metricSpec.direction)}` : undefined,
        visualImages.length > 0
          ? `已附带 ${visualImages.length} 张触发反馈的仿真图像（${visualImages.map((img) => basename(img)).join(", ")}），请结合误差曲线与关键帧定位异常原因。`
          : undefined,
        ctx.incomingEnvelope.watchdog
          ? `仿真监察员运行期诊断（请重点排查卡死/打转根因并修复）：\n${formatWatchdogForPrompt(ctx.incomingEnvelope.watchdog)}`
          : undefined,
        roomDelta.length
          ? `共享群聊更新：\n${roomDelta.map((message) => `[#${message.seq} ${message.sender}->${message.target}] ${message.content}`).join("\n")}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n\n");

      const policyGuard = {
        runId: run.id,
        executionId: execution.id,
        node,
        cwd,
        artifactsRoot,
        policy: effectivePolicy,
        isReadOnlyRole,
      };

      // Optional AGY structured output mode for reviewer nodes (OPT-06)
      let finalText = "";
      let externalTurnId: string | undefined;
      let review: ReviewVerdict | undefined;

      const useStructuredAgyReview =
        !privateTurn &&
        node.role === "reviewer" &&
        node.type === "agent.agy" &&
        effectivePolicy === "full_access" &&
        node.config.structuredOutput === true &&
        (Boolean(this.options.structuredTaskRunner) || adapter instanceof AgyAcpAdapter);

      if (useStructuredAgyReview) {
        const schemaPath = join(ctx.artifactsDir, "review-verdict.schema.json");
        atomicWriteFile(schemaPath, JSON.stringify(REVIEW_VERDICT_JSON_SCHEMA, null, 2) + "\n");
        const runner = this.options.structuredTaskRunner ?? runAgyStructuredTask;
        const structured = await runner<unknown>({
          cwd,
          prompt,
          jsonSchemaPath: schemaPath,
          model,
          effort,
          mode: isReadOnlyRole ? "plan" : "auto",
          signal,
        });
        if (structured.ok) {
          review = ReviewVerdictSchema.parse(structured.data);
          finalText = JSON.stringify(review, null, 2);
          activeSession.roomSeq = ctx.roomSeqTo ?? activeSession.roomSeq;
        } else {
          // Fall back to regular session turn + JSON repair if structured print runner fails
          const fallback = await this.turns.runTurn(
            { adapter, sessionId: activeSession.id, signal, onEvent: (event) => this.onEvent(ctx, event), policyGuard },
            prompt,
            model,
            effort,
            visualImages.length > 0 ? visualImages : undefined,
          );
          activeSession.roomSeq = ctx.roomSeqTo ?? activeSession.roomSeq;
          finalText = fallback.finalText;
          externalTurnId = fallback.turnId;
        }
      } else {
        const result = await this.turns.runTurn(
          { adapter, sessionId: activeSession.id, signal, onEvent: (event) => this.onEvent(ctx, event), policyGuard },
          prompt,
          model,
          effort,
          visualImages.length > 0 ? visualImages : undefined,
        );
        activeSession.roomSeq = ctx.roomSeqTo ?? activeSession.roomSeq;
        finalText = result.finalText;
        externalTurnId = result.turnId;
      }

      signal.throwIfAborted();

      // Reviewer JSON validation + single automatic repair turn (OPT-06)
      if (node.role === "reviewer" && !privateTurn && !review) {
        try {
          review = parseReview(finalText);
        } catch (firstErr) {
          const errDetail = firstErr instanceof Error ? firstErr.message : String(firstErr);
          const repairPrompt = [
            `角色：${agentName(node)}（${node.role}）`,
            `你刚才的审查输出未能通过 JSON Schema 校验：${errDetail}`,
            '请严格只返回一个合法的 JSON 对象（不要附加解释文字），必须包含布尔字段 "approved" 和字符串字段 "summary"，格式为：',
            '{"approved":true或false,"severity":"none|low|medium|high|critical","summary":"审查结论","issues":[{"description":"问题"}]}',
          ].join("\n");
          const repaired = await this.turns.runTurn(
            { adapter, sessionId: activeSession.id, signal, onEvent: (event) => this.onEvent(ctx, event), policyGuard },
            repairPrompt,
            model,
            effort,
          );
          signal.throwIfAborted();
          finalText = repaired.finalText;
          externalTurnId = repaired.turnId;
          review = parseReview(finalText);
        }
      }

      const artifacts = [...ctx.incomingEnvelope.artifacts];
      let commitSha = frozenSha ?? ctx.incomingEnvelope.commitSha;
      if (!isReadOnlyRole) {
        const snapshot = await this.worktrees.commitSnapshot({
          worktreePath: worktree,
          executionId: execution.id,
          fencingToken: token!,
          message: `SimFlow ${run.id} iteration ${execution.iteration} (${execution.id})`,
          signal,
        });
        commitSha = snapshot.commitSha;
        if (!snapshot.emptyDiff) {
          const diff = await this.worktrees.getDiffBetween(worktree, snapshot.parentSha, commitSha);
          const path = join(ctx.artifactsDir, "changes.patch");
          atomicWriteFile(path, diff);
          artifacts.push(path);
        }
      }

      if (!privateTurn) {
        const outputPath = join(ctx.artifactsDir, "response.md");
        atomicWriteFile(outputPath, finalText);
        artifacts.push(outputPath);
      }

      return {
        ok: true,
        summary: review?.summary ?? (finalText.slice(0, 240) || `${node.label} 完成执行`),
        responseText: finalText,
        externalTurnId,
        review,
        commitSha,
        artifacts,
        specContent: node.role === "architect" && !privateTurn ? finalText : undefined,
      };
    } catch (error) {
      if (error instanceof UnconfirmedTurnError) {
        safeToRelease = false;
        this.sessions.delete(sessionKey);
      }
      throw error;
    } finally {
      if (renewal) clearInterval(renewal);
      this.turns.expireExecutionToolApprovals(execution.id);
      activeOnRuntime.delete(execution.id);
      if (!isReadOnlyRole && safeToRelease && token !== undefined) {
        this.store.releaseWorktreeLease(worktree, execution.id, token);
        this.leaseOwners.delete(execution.id);
      }
    }
  }
}
