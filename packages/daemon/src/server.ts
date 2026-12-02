import { RunActivity } from "./run-activity.js";
import { pruneRunArtifacts } from "./run-ops.js";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AgyAcpAdapter,
  CodexAppServerAdapter,
  discoverCondaEnvironments,
  MuJoCoSimRunner,
  ShellCheckRunner,
} from "@simflow/adapters";
import { SimFlowStore, type WorkflowRunRow } from "@simflow/db";
import { WorkflowEngine, type NodeExecutionContext, type NodeExecutionOutcome } from "@simflow/engine";
import { isCompanionRole, type WorkflowGraphSpec } from "@simflow/protocol";
import { WorktreeManager } from "@simflow/worktree";
import { AgentExecutor } from "./agent-executor.js";
import { agentCliConfigPath, AgentRegistry } from "./agent-registry.js";
import { upgradeComponentGraphs } from "./graph-editor.js";
import { createRpcDispatcher } from "./rpc-router.js";
import { buildAdvisorContext } from "./run-state-builder.js";
import type { DaemonHandle, DaemonOptions } from "./types.js";
import { runSimNodeWithWatchdog } from "./watchdog-supervisor.js";
import { WorkspaceService } from "./workspace-service.js";
import { startWsTransport } from "./ws-transport.js";

export * from "./types.js";

const DEFAULT_CHECK_COMMAND = "pytest -q";

export async function startSimFlowDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const dataDir = opts.dataDir ?? join(homedir(), ".simflow");
  mkdirSync(dataDir, { recursive: true });
  const authToken = opts.authToken ?? randomBytes(24).toString("hex");
  const store = new SimFlowStore(opts.dbPath ?? join(dataDir, "simflow.db"));
  store.recoverInterruptedRuns();
  upgradeComponentGraphs(store);

  const worktrees = new WorktreeManager(store, join(dataDir, "worktrees"));
  const adapters = opts.adapters ?? { codex: new CodexAppServerAdapter(), agy: new AgyAcpAdapter() };
  const registry = new AgentRegistry(adapters, agentCliConfigPath(dataDir));
  const readOnlyAgyAdapter = opts.adapters ? undefined : new AgyAcpAdapter({ sandbox: true });
  const simRunner = new MuJoCoSimRunner();
  const shellCheckRunner = new ShellCheckRunner();

  const activity = new RunActivity();
  const jobs = new Map<string, Promise<void>>();
  const pendingReschedule = new Set<string>();
  const clarifications = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  const pendingClarifications = new Map<string, { targets: string[]; seq: number }[]>();
  const advisorQueues = new Map<string, Promise<void>>();
  const activeWatchdogs = new Set<Promise<void>>();
  const advisorShutdown = new AbortController();
  let closing: Promise<void> | undefined;
  let transportBroadcast: (payload: Record<string, unknown>) => void = () => {};

  const broadcast = (payload: Record<string, unknown>): void => transportBroadcast(payload);

  const workspace = new WorkspaceService({ store, worktrees, registry, readOnlyAgy: readOnlyAgyAdapter, dataDir, broadcast });

  const publishRunEvent = (runId: string, seq: number, kind: string, payload: Record<string, unknown>): void => {
    broadcast({ type: "run_event", runId, seq, kind, payload });
  };

  const publish = (runId: string, kind: string, payload: Record<string, unknown>): void => {
    const event = store.appendRunEvent(runId, kind, payload);
    publishRunEvent(runId, event.seq, kind, payload);
  };

  const artifactsRoot = (run: WorkflowRunRow): string => {
    const repo = realpathSync(store.getProject(run.project_id)?.repo_path ?? dataDir);
    let path = repo;
    for (const part of [".simflow", "runs", run.id]) {
      path = join(path, part);
      if (existsSync(path) && realpathSync(path) !== path) throw new Error("运行工件目录包含符号链接");
    }
    return path;
  };

  const scheduleAdvisor = (runId: string, nodeId: string, work: () => Promise<unknown>): void => {
    const key = `${runId}/${nodeId}`;
    const task = (advisorQueues.get(key) ?? Promise.resolve())
      .then(work)
      .then(() => {})
      .catch((error: unknown) => {
        if (!advisorShutdown.signal.aborted) publish(runId, "advisor_error", { nodeId, error: String(error) });
      })
      .finally(() => {
        if (advisorQueues.get(key) === task) advisorQueues.delete(key);
      });
    advisorQueues.set(key, task);
  };

  const agents = new AgentExecutor(
    store,
    worktrees,
    registry,
    (ctx, event) => {
      broadcast({
        type: "agent_event",
        runId: ctx.run.id,
        generation: ctx.run.generation,
        nodeId: ctx.node.id,
        executionId: ctx.execution.id,
        event,
      });
    },
    {
      readOnlyAgyAdapter,
      onApprovalRequested: (runId, payload) => publish(runId, "approval_waiting", payload),
    },
  );

  const engine: WorkflowEngine = new WorkflowEngine(store, {
    runArtifactsBaseDir: artifactsRoot,
    onEvent: publishRunEvent,
    runClarification: async ({ run, node, roomDelta, addressedSeq, turnId, signal }) =>
      agents.discussion.clarify({
        run,
        node,
        roomDelta,
        turnId,
        addressedSeq,
        context: isCompanionRole(node.role) ? buildAdvisorContext(store, run, artifactsRoot) : undefined,
        signal,
        onClarifyEvent: (targetNode, activeTurnId, event) => {
          broadcast({
            type: "clarification_event",
            runId: run.id,
            nodeId: targetNode.id,
            turnId: activeTurnId,
            event,
          });
        },
      }),
    prepareHumanGate: async (run, node, envelope, signal) => {
      const graph = JSON.parse(run.workflow_json) as WorkflowGraphSpec;
      if (graph.worktreeMode === "per_dev_branch" && envelope.commitSha && !graph.edges.some(e => e.source === node.id)) {
        await worktrees.publishBranchResult(run.worktree_path, envelope.commitSha, signal);
      }
    },
    runNode: async (ctx) => {
      const graph = JSON.parse(ctx.run.workflow_json) as WorkflowGraphSpec;
      if (graph.worktreeMode !== "per_dev_branch") return executeNode(ctx);
      const input = ctx.incomingEnvelope;
      const shas = ctx.node.type === "control.join"
        ? (input.joinedEnvelopes ?? []).flatMap(e => e.commitSha ? [e.commitSha] : [])
        : [];
      const commitSha = shas.length ? await worktrees.combineCommits(ctx.run.worktree_path, shas)
        : input.commitSha ?? await worktrees.getHeadSha(ctx.run.worktree_path);
      ctx = { ...ctx, incomingEnvelope: { ...input, commitSha } };
      const outcome = await executeNode(ctx);
      const resultSha = outcome.commitSha ?? commitSha;
      if (outcome.ok && (ctx.node.type === "control.join" || ctx.node.type === "control.loop_gate" ||
        !graph.edges.some(e => e.source === ctx.node.id))) {
        ctx.signal.throwIfAborted();
        await worktrees.publishBranchResult(ctx.run.worktree_path, resultSha, ctx.signal);
      }
      return { ...outcome, commitSha: resultSha };
    },
  });
  engine.settleRunsOverIterationLimit();

  async function executeNode(ctx: NodeExecutionContext): Promise<NodeExecutionOutcome> {
    if (ctx.node.type === "sim.mujoco") {
      return runSimNodeWithWatchdog(
        {
          store,
          agents,
          simRunner,
          getEngine: () => engine,
          artifactsRoot,
          broadcast,
          publish,
          activeWatchdogs,
          advisorShutdown,
          isClosing: () => Boolean(closing),
        },
        ctx,
      );
    }

    if (ctx.node.type === "check.shell") {
      const { cwd, sha } = await agents.frozenTree(ctx, artifactsRoot(ctx.run));
      const project = store.getProject(ctx.run.project_id);
      const condaEnv = ctx.node.config.condaEnv ?? project?.conda_env ?? undefined;
      const condaBin = condaEnv ? (await discoverCondaEnvironments()).condaBin : null;
      if (condaEnv && !condaBin) throw new Error(`找不到 Conda，无法启动配置的环境 ${condaEnv}`);
      const outDir = join(ctx.artifactsDir, "check");
      const result = await shellCheckRunner.run({
        condaBin: condaBin ?? undefined,
        condaEnv,
        cwd,
        command: ctx.node.config.checkCommand ?? DEFAULT_CHECK_COMMAND,
        outDir,
        timeoutSeconds: ctx.node.config.timeoutSeconds ?? 120,
        signal: ctx.signal,
        onStdout: (chunk) => broadcast({ type: "check_log", runId: ctx.run.id, nodeId: ctx.node.id, stream: "stdout", chunk }),
        onStderr: (chunk) => broadcast({ type: "check_log", runId: ctx.run.id, nodeId: ctx.node.id, stream: "stderr", chunk }),
      });
      return {
        ok: result.check.passed,
        recoverableFailure: ctx.node.config.failMode !== "hard_fail",
        summary: result.diagnostics,
        check: result.check,
        errorMessage: result.check.passed ? undefined : result.diagnostics,
        errorStderr: result.check.stderrTail || undefined,
        commitSha: sha,
        artifacts: [result.logPath],
      };
    }

    if (
      ctx.node.type === "control.loop_gate" ||
      ctx.node.type === "control.router" ||
      ctx.node.type === "control.human_gate" ||
      ctx.node.type === "control.join"
    ) {
      return {
        ok: true,
        summary: ctx.node.type === "control.router" ? `${ctx.node.label} 已完成分支路由` : ctx.incomingEnvelope.summary,
        review: ctx.incomingEnvelope.review,
        check: ctx.incomingEnvelope.check,
        human: ctx.incomingEnvelope.human,
        report: ctx.incomingEnvelope.report,
        reportStatus: ctx.incomingEnvelope.reportStatus,
        runnerStatus: ctx.incomingEnvelope.runnerStatus,
        watchdog: ctx.incomingEnvelope.watchdog,
        commitSha: ctx.incomingEnvelope.commitSha,
        artifacts: ctx.incomingEnvelope.artifacts,
      };
    }

    if (ctx.node.type.startsWith("agent.")) return agents.run(ctx, artifactsRoot(ctx.run));
    throw new Error(`运行器不支持节点类型 ${ctx.node.type}`);
  }

  const cancelClarification = async (runId: string): Promise<void> => {
    pendingClarifications.delete(runId);
    const active = clarifications.get(runId);
    if (!active) return;
    active.controller.abort(new Error("群聊讨论已中断"));
    await active.promise.catch(() => {});
  };

  const scheduleClarification = (runId: string, targets: string[], seq: number): void => {
    if (closing || !targets.length) return;
    const queue = pendingClarifications.get(runId) ?? [];
    queue.push({ targets, seq });
    pendingClarifications.set(runId, queue);
    if (clarifications.has(runId)) return;
    const controller = new AbortController();
    const promise = (async () => {
      while (queue.length && !controller.signal.aborted) {
        const { targets, seq } = queue.shift()!;
        const results = await Promise.allSettled(
          targets.map((nodeId) => engine.runClarificationRound(runId, nodeId, controller.signal, seq)),
        );
        if (!closing && !controller.signal.aborted) {
          for (const [index, result] of results.entries()) {
            if (result.status === "rejected") {
              publish(runId, "clarification_failed", { nodeId: targets[index], reason: String(result.reason) });
            }
          }
        }
      }
    })()
      .catch((error: unknown) => {
        if (!closing && !controller.signal.aborted) publish(runId, "clarification_failed", { reason: String(error) });
      })
      .finally(() => {
        pendingClarifications.delete(runId);
        clarifications.delete(runId);
        broadcast({ type: "clarification_idle", runId });
      });
    clarifications.set(runId, { controller, promise });
  };

  const schedule = (runId: string): void => {
    if (closing || activity.isDeleting(runId)) return;
    if (jobs.has(runId)) {
      pendingReschedule.add(runId);
      return;
    }
    const job = engine
      .runUntilBlocked(runId)
      .catch((error: unknown) => {
        if (closing || !store.getRun(runId)) return;
        store.updateRunStatus(runId, "failed");
        publish(runId, "workflow_failed", { reason: error instanceof Error ? error.message : String(error) });
      })
      .then(async () => {
        const run = store.getRun(runId);
        if (!run || closing || !activity.idle(runId) || clarifications.has(runId) ||
          [...advisorQueues.keys()].some(key => key.startsWith(runId + "/"))) return;
        try {
          await activity.exclusive(runId, false, () => pruneRunArtifacts({
            store, worktrees, artifactsRoot, publish, trackViewer: activity.trackViewer.bind(activity),
          }, run, { keepSnapshots: 3, removeNonBestVideos: false }));
        } catch (error) {
          publish(runId, "artifact_cleanup_failed", { reason: String(error) });
        }
      })
      .finally(() => {
        jobs.delete(runId);
        if (pendingReschedule.delete(runId) && !closing) schedule(runId);
      });
    jobs.set(runId, job);
  };

  const dispatch = createRpcDispatcher({
    workspace,
    store,
    worktrees,
    registry,
    agents,
    engine,
    jobs,
    clarifications,
    advisorQueues,
    activity, advisorShutdown,
    artifactsRoot,
    broadcast,
    publish,
    schedule,
    scheduleClarification,
    cancelClarification,
    scheduleAdvisor,
  });

  let transport: Awaited<ReturnType<typeof startWsTransport>>;
  try {
    transport = await startWsTransport({
      port: opts.port,
      authToken,
      getHealthPayload: () => ({
        ok: true,
        codexEpoch: adapters.codex.connectionEpoch,
        agyEpoch: adapters.agy.connectionEpoch,
      }),
      isClosing: () => Boolean(closing),
      dispatch,
    });
    transportBroadcast = transport.broadcast;
    await workspace.recover();
  } catch (error) {
    store.close();
    throw error;
  }

  return {
    port: transport.port,
    authToken,
    store,
    close: () =>
      (closing ??= (async () => {
        advisorShutdown.abort(new Error("后台正在关闭"));
        pendingClarifications.clear();
        for (const active of clarifications.values()) active.controller.abort(new Error("后台正在关闭"));
        engine.stop();
        simRunner.killActive();
        shellCheckRunner.killActive();
        await Promise.allSettled([
          ...Array.from(clarifications.values(), (c) => c.promise),
          ...jobs.values(),
          ...advisorQueues.values(),
          ...activeWatchdogs,
          workspace.close(),
          registry.stop(),
          ...(readOnlyAgyAdapter ? [readOnlyAgyAdapter.stop()] : []),
          transport.close(),
        ]);
        await activity.drain();
        await engine.flushTranscripts();
        store.close();
      })()),
  };
}
