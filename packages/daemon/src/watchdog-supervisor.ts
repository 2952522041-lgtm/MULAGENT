import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  discoverCondaEnvironments,
  MuJoCoSimRunner,
  SimTelemetryTracker,
  type SimTelemetrySnapshot,
} from "@simflow/adapters";
import type { SimFlowStore, WorkflowRunRow } from "@simflow/db";
import {
  evaluateSafeCondition,
  resolveGraphPrimaryMetric,
  type NodeExecutionContext,
  type NodeExecutionOutcome,
  type WorkflowEngine,
} from "@simflow/engine";
import type { SimReport, SimWatchdogSummary, WatchdogVerdict, WorkflowGraphSpec } from "@simflow/protocol";
import type { AgentExecutor } from "./agent-executor.js";

const DEFAULT_SIM_COMMAND = 'python3 scripts/eval_sim.py --out-dir "$SIMFLOW_OUT_DIR"';

export interface WatchdogSupervisorDeps {
  store: SimFlowStore;
  agents: AgentExecutor;
  simRunner: MuJoCoSimRunner;
  getEngine: () => WorkflowEngine;
  artifactsRoot: (run: WorkflowRunRow) => string;
  broadcast: (payload: Record<string, unknown>) => void;
  publish: (runId: string, kind: string, payload: Record<string, unknown>) => void;
  activeWatchdogs: Set<Promise<void>>;
  advisorShutdown: AbortController;
  isClosing: () => boolean;
}

export async function runSimNodeWithWatchdog(
  deps: WatchdogSupervisorDeps,
  ctx: NodeExecutionContext,
): Promise<NodeExecutionOutcome> {
  const { store, agents, simRunner, getEngine, artifactsRoot, broadcast, publish, activeWatchdogs, advisorShutdown, isClosing } = deps;
  const { cwd, sha } = await agents.frozenTree(ctx, artifactsRoot(ctx.run));
  const project = store.getProject(ctx.run.project_id);
  const condaEnv = ctx.node.config.condaEnv ?? project?.conda_env ?? undefined;
  const condaBin = condaEnv ? (await discoverCondaEnvironments()).condaBin : null;
  if (condaEnv && !condaBin) throw new Error(`找不到 Conda，无法启动配置的环境 ${condaEnv}`);
  const outDir = join(ctx.artifactsDir, "sim");
  const simCommand = ctx.node.config.simCommand ?? DEFAULT_SIM_COMMAND;
  const graph = JSON.parse(ctx.run.workflow_json) as WorkflowGraphSpec;

  const agentNodes = graph.nodes.filter((n) => n.type.startsWith("agent."));
  const watchdogNodeId =
    ctx.node.config.watchdogEnabled === false
      ? undefined
      : (agentNodes.find((n) => n.id === ctx.node.config.watchdogNodeId) ??
          agentNodes.find((n) => n.role === "watchdog"))?.id;

  const tracker = new SimTelemetryTracker(simCommand, outDir);
  const watchdogAbort = new AbortController();
  const simDoneAbort = new AbortController();
  const simSignal = AbortSignal.any([ctx.signal, watchdogAbort.signal]);
  const inspectSignal = AbortSignal.any([ctx.signal, simDoneAbort.signal, advisorShutdown.signal]);

  let simFinished = false;
  let watchdogTimer: NodeJS.Timeout | undefined;
  let inspection: Promise<void> | undefined;
  let checkInFlight = false;
  let checkIndex = 0;
  let lastWatchdogSummary: SimWatchdogSummary | undefined;
  let triggeredStall: { summary: SimWatchdogSummary; snapshot: SimTelemetrySnapshot } | null = null;

  const scheduleWatchdogCheck = (delayMs: number): void => {
    if (!watchdogNodeId || simFinished || inspectSignal.aborted || watchdogAbort.signal.aborted) return;
    watchdogTimer = setTimeout(() => {
      watchdogTimer = undefined;
      const p = executeWatchdogCheck();
      inspection = p;
      activeWatchdogs.add(p);
      void p.finally(() => activeWatchdogs.delete(p));
    }, delayMs);
    watchdogTimer.unref();
  };

  const executeWatchdogCheck = async (): Promise<void> => {
    if (!watchdogNodeId || simFinished || inspectSignal.aborted || watchdogAbort.signal.aborted || checkInFlight) return;
    checkInFlight = true;
    let turnId: string | undefined;
    try {
      checkIndex += 1;
      const currentCheck = checkIndex;
      const snapshot = await tracker.collectSnapshot();
      if (simFinished || inspectSignal.aborted || watchdogAbort.signal.aborted || isClosing()) return;

      const latestRun = store.getRun(ctx.run.id);
      if (!latestRun || latestRun.generation !== ctx.execution.generation) return;
      const latestGraph = JSON.parse(latestRun.workflow_json) as WorkflowGraphSpec;
      const watchdogNode = latestGraph.nodes.find((n) => n.id === watchdogNodeId && n.type.startsWith("agent."));
      if (!watchdogNode) return;

      const prepared = store.prepareAgentTurnWithRoomDelta({
        runId: ctx.run.id,
        nodeId: watchdogNode.id,
        iteration: ctx.execution.iteration,
        promptRef: "watchdog/inspect",
        promptSummary: `[仿真巡检 #${currentCheck} · ${Math.round(snapshot.elapsedSec)}s] ${ctx.node.label}`,
        ignoreDeferredCeiling: true,
      });
      turnId = prepared.turnId;

      publish(ctx.run.id, "watchdog_check_started", {
        watchdogNodeId: watchdogNode.id,
        simNodeId: ctx.node.id,
        executionId: ctx.execution.id,
        iteration: ctx.execution.iteration,
        checkIndex: currentCheck,
        elapsedSec: snapshot.elapsedSec,
        turnId,
        evidenceSummary: snapshot.evidenceSummary,
      });

      const inspection = await agents.discussion.inspectSimulation({
        run: latestRun,
        watchdogNode,
        simNode: ctx.node,
        iteration: ctx.execution.iteration,
        checkIndex: currentCheck,
        turnId,
        snapshot,
        signal: inspectSignal,
        onEvent: (event) => {
          broadcast({
            type: "agent_event",
            runId: ctx.run.id,
            generation: ctx.execution.generation,
            nodeId: watchdogNode.id,
            executionId: ctx.execution.id,
            event,
          });
        },
      });

      if (simFinished || inspectSignal.aborted || isClosing()) {
        if (!isClosing() && turnId) {
          store.markAgentTurnUnknownOrFailed(turnId, "interrupted");
          publish(ctx.run.id, "watchdog_check_finished", {
            watchdogNodeId: watchdogNode.id,
            simNodeId: ctx.node.id,
            executionId: ctx.execution.id,
            checkIndex: currentCheck,
            turnId,
            aborted: true,
          });
        }
        return;
      }

      const verdict = inspection.verdict;
      const onStall = ctx.node.config.watchdogOnStall ?? "kill_and_feedback";
      const confidenceThreshold = ctx.node.config.watchdogConfidenceThreshold ?? 0.7;
      const isAbnormal = verdict.status === "hung" || verdict.status === "spinning";
      const shouldAbort =
        onStall === "kill_and_feedback" &&
        isAbnormal &&
        verdict.recommendedAction === "kill_and_feedback" &&
        verdict.confidence >= confidenceThreshold;

      const summary: SimWatchdogSummary = {
        nodeId: watchdogNode.id,
        checkedAt: Date.now(),
        elapsedSec: snapshot.elapsedSec,
        checkIndex: currentCheck,
        verdict,
        abortedSim: shouldAbort,
        evidenceSummary: snapshot.evidenceSummary,
      };
      lastWatchdogSummary = summary;

      store.confirmAgentTurnDelivered({
        turnId,
        externalTurnId: inspection.externalTurnId ?? null,
        status: "done",
        responseText: formatWatchdogReportMarkdown(summary, shouldAbort),
        reasoningSummary: inspection.reasoningSummary,
      });

      publish(ctx.run.id, "watchdog_check_finished", {
        watchdogNodeId: watchdogNode.id,
        simNodeId: ctx.node.id,
        executionId: ctx.execution.id,
        iteration: ctx.execution.iteration,
        checkIndex: currentCheck,
        elapsedSec: snapshot.elapsedSec,
        turnId,
        status: verdict.status,
        confidence: verdict.confidence,
        reason: verdict.reason,
        abortedSim: shouldAbort,
      });

      if (shouldAbort) {
        triggeredStall = { summary, snapshot };
        getEngine().postGroupMessage({
          runId: ctx.run.id,
          sender: watchdogNode.id,
          target: "all",
          kind: "watchdog_alert",
          content: formatWatchdogRoomAlert(ctx.execution.iteration, summary, true),
          attachments: [...snapshot.previewImagePaths, ...snapshot.heartbeatPaths],
        });
        watchdogAbort.abort(new Error(`仿真监察判定${watchdogStatusLabel(verdict.status)}：${verdict.reason}`));
        return;
      }

      if (isAbnormal || verdict.status === "uncertain") {
        getEngine().postGroupMessage({
          runId: ctx.run.id,
          sender: watchdogNode.id,
          target: "all",
          kind: "watchdog_alert",
          content: formatWatchdogRoomAlert(ctx.execution.iteration, summary, false),
          attachments: snapshot.previewImagePaths,
        });
      }

      const initialDelaySec = ctx.node.config.watchdogInitialDelaySeconds ?? 300;
      const intervalSec = ctx.node.config.watchdogIntervalSeconds ?? initialDelaySec;
      if (intervalSec > 0 && !simFinished && !inspectSignal.aborted) {
        scheduleWatchdogCheck(intervalSec * 1000);
      }
    } catch (error) {
      if (isClosing()) return;
      const interrupted = simFinished || inspectSignal.aborted;
      const reason = error instanceof Error ? error.message : String(error);
      if (turnId) {
        store.confirmAgentTurnDelivered({
          turnId,
          status: interrupted ? "interrupted" : "failed",
          responseText: interrupted ? "仿真已先于巡检结束，本次巡检已取消。" : `巡检失败：${reason}`,
        });
        if (interrupted) {
          publish(ctx.run.id, "watchdog_check_finished", {
            watchdogNodeId,
            simNodeId: ctx.node.id,
            executionId: ctx.execution.id,
            checkIndex,
            turnId,
            aborted: true,
          });
        }
      }
      if (!interrupted) {
        publish(ctx.run.id, "watchdog_check_failed", {
          watchdogNodeId,
          simNodeId: ctx.node.id,
          executionId: ctx.execution.id,
          checkIndex,
          reason,
        });
        const initialDelaySec = ctx.node.config.watchdogInitialDelaySeconds ?? 300;
        const intervalSec = ctx.node.config.watchdogIntervalSeconds ?? initialDelaySec;
        if (intervalSec > 0 && !simFinished && !inspectSignal.aborted) {
          scheduleWatchdogCheck(intervalSec * 1000);
        }
      }
    } finally {
      checkInFlight = false;
    }
  };

  if (watchdogNodeId) {
    const initialDelaySec = ctx.node.config.watchdogInitialDelaySeconds ?? 300;
    scheduleWatchdogCheck(initialDelaySec * 1000);
  }

  const isMultiSeed = ctx.node.config.seedMode === "multi";
  try {
    if (isMultiSeed) {
      const metricSpec = resolveGraphPrimaryMetric(graph, { simNodeId: ctx.node.id });
      const primaryMetric = metricSpec.primaryMetric;
      const passExpr = metricSpec.passExpression;
      const isPerSeedExpr =
        Boolean(passExpr) &&
        !/\b(?:pass_rate|exploded_count|seed_count|worst_seed)\b|_(?:mean|std|min|median|p95|max)\b/.test(passExpr!);

      const result = await simRunner.runMultiSeed({
        condaBin: condaBin ?? undefined,
        condaEnv,
        cwd,
        command: simCommand,
        outDir,
        timeoutSeconds: ctx.node.config.timeoutSeconds ?? 180,
        seeds: ctx.node.config.seedList,
        seedCount: ctx.node.config.seedCount ?? 10,
        workers: ctx.node.config.seedWorkers ?? 4,
        renderMode: ctx.node.config.seedRenderMode ?? "anomalies_and_median",
        primaryMetric,
        metricDirection: metricSpec.direction,
        evaluateSeedPass: isPerSeedExpr
          ? (seedReport) => {
              const ev = evaluateSafeCondition(passExpr!, { report: seedReport });
              return ev.ok && ev.value;
            }
          : undefined,
        signal: simSignal,
        onProcessSpawn: (info) => tracker.recordProcessSpawn(info),
        onProcessExit: (info) => tracker.recordProcessExit(info.pid),
        onProgress: (progress) => {
          tracker.recordMultiSeedProgress(progress.completed, progress.total, progress.seed);
          broadcast({ type: "sim_seed_progress", runId: ctx.run.id, nodeId: ctx.node.id, ...progress });
        },
        onStdout: (chunk) => {
          tracker.recordStdout(chunk);
          broadcast({ type: "sim_log", runId: ctx.run.id, stream: "stdout", chunk });
        },
        onStderr: (chunk) => {
          tracker.recordStderr(chunk);
          broadcast({ type: "sim_log", runId: ctx.run.id, stream: "stderr", chunk });
        },
      });
      const report = result.report;
      if (report && lastWatchdogSummary) report.watchdog = lastWatchdogSummary;
      return {
        ok: result.runnerStatus === "completed" && result.reportStatus === "valid",
        recoverableSimFailure: true,
        summary: result.diagnostics || `MuJoCo 多种子状态=${result.runnerStatus}，报告=${result.reportStatus}`,
        report,
        reportStatus: result.reportStatus,
        runnerStatus: result.runnerStatus,
        watchdog: lastWatchdogSummary,
        errorMessage: result.diagnostics || undefined,
        errorStderr: result.stderrTail,
        commitSha: sha,
        artifacts: report
          ? Array.from(new Set([join(outDir, "metrics.json"), join(outDir, "seed_summary.json"), ...report.artifacts.plots, ...report.artifacts.keyframes]))
          : [],
        manifest: {
          glBackend: result.glBackend,
          condaEnv: condaEnv ?? null,
          consensusVersion: ctx.consensusVersion,
          seedMode: "multi",
          metricDirection: metricSpec.direction,
          ...(lastWatchdogSummary ? { watchdog: lastWatchdogSummary } : {}),
        },
      };
    }

    const result = await simRunner.run({
      condaBin: condaBin ?? undefined,
      condaEnv,
      cwd,
      command: simCommand,
      outDir,
      timeoutSeconds: ctx.node.config.timeoutSeconds ?? 180,
      signal: simSignal,
      onProcessSpawn: (info) => tracker.recordProcessSpawn(info),
      onProcessExit: (info) => tracker.recordProcessExit(info.pid),
      onStdout: (chunk) => {
        tracker.recordStdout(chunk);
        broadcast({ type: "sim_log", runId: ctx.run.id, stream: "stdout", chunk });
      },
      onStderr: (chunk) => {
        tracker.recordStderr(chunk);
        broadcast({ type: "sim_log", runId: ctx.run.id, stream: "stderr", chunk });
      },
    });
    const report = result.report;
    if (report) {
      const safeArtifactPath = (artifactPath: string): string | null => {
        const full = resolve(outDir, artifactPath);
        const rel = relative(outDir, full);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
        return full;
      };
      report.artifacts = {
        video: report.artifacts.video ? safeArtifactPath(report.artifacts.video) : null,
        plots: report.artifacts.plots.map(safeArtifactPath).filter((p): p is string => p !== null),
        keyframes: report.artifacts.keyframes.map(safeArtifactPath).filter((p): p is string => p !== null),
      };
      if (lastWatchdogSummary) report.watchdog = lastWatchdogSummary;
    }
    return {
      ok: result.runnerStatus === "completed" && result.reportStatus === "valid",
      recoverableSimFailure: true,
      summary: result.diagnostics || `MuJoCo 状态=${result.runnerStatus}，报告=${result.reportStatus}`,
      report,
      reportStatus: result.reportStatus,
      runnerStatus: result.runnerStatus,
      watchdog: lastWatchdogSummary,
      errorMessage: result.diagnostics || undefined,
      errorStderr: result.stderrTail,
      commitSha: sha,
      artifacts: report ? Array.from(new Set([join(outDir, "metrics.json"), ...report.artifacts.plots, ...report.artifacts.keyframes])) : [],
      manifest: {
        glBackend: result.glBackend,
        condaEnv: condaEnv ?? null,
        consensusVersion: ctx.consensusVersion,
        ...(lastWatchdogSummary ? { watchdog: lastWatchdogSummary } : {}),
      },
    };
  } catch (error) {
    const stall = triggeredStall as { summary: SimWatchdogSummary; snapshot: SimTelemetrySnapshot } | null;
    if (!ctx.signal.aborted && watchdogAbort.signal.aborted && stall) {
      const { summary, snapshot } = stall;
      const hbSimTime = snapshot.heartbeats[0]?.data?.sim_time;
      const statusLabel = watchdogStatusLabel(summary.verdict.status);
      const diagnostics = [
        `仿真监察判定${statusLabel}（置信度 ${Math.round(summary.verdict.confidence * 100)}%，运行 ${summary.elapsedSec}s）：${summary.verdict.reason}`,
        summary.verdict.suspectedCause ? `可能根因：${summary.verdict.suspectedCause}` : undefined,
        summary.verdict.suggestedFix ? `修复建议：${summary.verdict.suggestedFix}` : undefined,
        summary.evidenceSummary ? `现场探针：${summary.evidenceSummary}` : undefined,
      ]
        .filter(Boolean)
        .join("；");
      const stalledReport: SimReport = {
        status: "stalled",
        exploded: true,
        sim_duration_sec: typeof hbSimTime === "number" && Number.isFinite(hbSimTime) ? hbSimTime : null,
        wall_time_sec: snapshot.elapsedSec,
        metrics: {},
        checks: [{ name: "watchdog_liveness", passed: false, detail: `${statusLabel}：${summary.verdict.reason}` }],
        artifacts: { video: null, plots: [], keyframes: snapshot.previewImagePaths },
        diagnostics,
        watchdog: summary,
      };
      return {
        ok: false,
        recoverableSimFailure: true,
        summary: `[监察中止·${statusLabel}] ${summary.verdict.reason}`,
        report: stalledReport,
        reportStatus: "missing",
        runnerStatus: "stalled",
        watchdog: summary,
        errorMessage: diagnostics,
        errorStderr: tracker.getStderrTail(),
        commitSha: sha,
        artifacts: [...snapshot.previewImagePaths, ...snapshot.heartbeatPaths],
        manifest: {
          glBackend: "none",
          condaEnv: condaEnv ?? null,
          consensusVersion: ctx.consensusVersion,
          watchdog: summary,
          ...(isMultiSeed ? { seedMode: "multi" } : {}),
        },
      };
    }
    throw error;
  } finally {
    simFinished = true;
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
    simDoneAbort.abort(new Error("仿真已结束"));
    await inspection;
  }
}

function watchdogStatusLabel(status: WatchdogVerdict["status"]): string {
  switch (status) {
    case "healthy":
      return "运行正常";
    case "spinning":
      return "疑似原地打转 / 震荡循环";
    case "hung":
      return "疑似卡死 / 进程停滞";
    default:
      return "暂未确诊，继续观察";
  }
}

function formatWatchdogReportMarkdown(summary: SimWatchdogSummary, abortedSim: boolean): string {
  const { verdict } = summary;
  const pct = Math.round(verdict.confidence * 100);
  const actionText = abortedSim
    ? "已自动终止仿真并回流给主架构师修复"
    : verdict.status === "healthy"
      ? "继续运行"
      : "已在群聊发出告警，继续观察";
  return [
    `**巡检结论**：${watchdogStatusLabel(verdict.status)}（置信度 ${pct}%，运行 ${summary.elapsedSec}s）`,
    summary.evidenceSummary ? `**现场探针**：${summary.evidenceSummary}` : undefined,
    `**诊断依据**：${verdict.reason}`,
    verdict.suspectedCause ? `**可能根因**：${verdict.suspectedCause}` : undefined,
    verdict.suggestedFix ? `**修复建议**：${verdict.suggestedFix}` : undefined,
    `**处置动作**：${actionText}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function formatWatchdogRoomAlert(iteration: number, summary: SimWatchdogSummary, abortedSim: boolean): string {
  const { verdict } = summary;
  const pct = Math.round(verdict.confidence * 100);
  return [
    `[Iter #${iteration}] 仿真监察（运行 ${summary.elapsedSec}s）判定 **${watchdogStatusLabel(verdict.status)}**（置信度 ${pct}%）：${verdict.reason}`,
    summary.evidenceSummary ? `- 现场探针：${summary.evidenceSummary}` : undefined,
    verdict.suspectedCause ? `- 可能根因：${verdict.suspectedCause}` : undefined,
    verdict.suggestedFix ? `- 修复建议：${verdict.suggestedFix}` : undefined,
    abortedSim ? "- 处置：已自动终止当前仿真进程，并将诊断与现场信息直接回流给主架构师修复。" : "- 处置：已发出告警，仿真继续运行。",
  ]
    .filter(Boolean)
    .join("\n");
}
